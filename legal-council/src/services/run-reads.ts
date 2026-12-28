/**
 * Read side of simulation runs: run views, case run lists, outcomes, transcripts, results,
 * comparison and export. Nothing here starts, stops or changes a run.
 *
 * Every transcript query covers a parent run and its sub-runs ('<run>-<n>') through the same filter.
 */

import type Database from 'better-sqlite3';
import { getCaseById } from '../db/cases.js';
import type { Run, RunStatus, Transcript } from '../db/types.js';
import { getRunById } from '../db/runs.js';
import {
  countTranscriptRows,
  listOutcomeRows,
  listActorParticipation,
  listTopLevelRunRows,
  listTranscriptPage,
  listTranscriptRowsForRun,
  listTranscriptRowsSince,
  sumRunSpends,
} from '../db/run-reads.js';
import { loadBundledProcedures } from '../engine/procedure-loader.js';
import { outcomeForRole, type ClassifiedOutcome } from '../engine/outcome-classifier.js';
import { toProcedureList, type ProcedureListEntry } from '../core/procedures/types.js';
import { projectSeats, type Seat, type SeatParticipation } from '../core/seats.js';
import type { ProcedureDefinition } from '../types/engine.js';
import type { CaseRole } from '../types/domain.js';
import { ServiceError } from './errors.js';
import { parseStoredRunJson } from './stored-json.js';
import type { LaunchRegistry } from './launch-registry.js';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface RunView {
  id: string;
  /** Spend recorded so far across the run's sub-runs, in USD. Updates while the run is active. */
  spend_usd: number;
  case_id: string;
  procedure_id: string;
  n_runs: number;
  status: RunStatus;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  cost_estimate_usd: number;
  cost_cap_usd: number;
  error_message: string | null;
  active_in_this_process: boolean;
  /** Parent-level seat projection: procedure roles plus observed actors. */
  seats: Seat[];
}

/** Raw persisted run record for internal CLI renderers that need fields outside RunView. */
export function getRunRecord(db: Database.Database, runId: string): Run | null {
  return getRunById(db, runId) ?? null;
}

type RunRow = Run;

export interface OutcomeView {
  id: string;
  procedure_id: string;
  normalized_outcome: string;
  fatti: string;
  diritto: string;
  motivazione: string;
  dispositivo: string;
  penal_part: unknown;
  total_spend_usd: number;
  labelled_simulata: true;
}

/** One transcript entry of a run or one of its sub-runs. */
export interface TranscriptEntry {
  id: string;
  run_id: string;
  sequence: number;
  actor: string;
  act_type: string;
  content: string;
  is_ai_generated: boolean;
  phase_id: string;
  turn_act: string;
  timestamp: string;
  /** Seat identity: equals the stored `actor`. */
  seat: string;
}

/** Transcript entries written after a cursor, and the cursor to resume from. */
export interface TranscriptPage {
  entries: TranscriptEntry[];
  next_after: number;
}

export interface RunResults {
  run: RunView;
  outcomes: OutcomeView[];
  transcript_count: number;
  total_spend_usd: number;
}

/** Results of two runs side by side. */
export interface RunComparison {
  left: RunResults;
  right: RunResults;
}

// ─── Procedures ──────────────────────────────────────────────────────────────

export function listProcedures(): ProcedureListEntry[] {
  return toProcedureList(loadBundledProcedures());
}

// ─── Reading runs ────────────────────────────────────────────────────────────

function toRunView(row: RunRow, registry: LaunchRegistry): RunView {
  return {
    id: row.id,
    case_id: row.case_id,
    procedure_id: row.procedure_id,
    n_runs: row.n_runs,
    status: row.status,
    created_at: row.created_at,
    started_at: row.started_at,
    completed_at: row.completed_at,
    cost_estimate_usd: row.cost_estimate_usd,
    cost_cap_usd: row.cost_cap_usd,
    error_message: row.error_message,
    active_in_this_process: registry.has(row.id),
    spend_usd: 0,
    seats: [],
  };
}

// ─── Seats ───────────────────────────────────────────────────────────────────

/** Bundled definitions, loaded at most once per request. `null` means they could not be read. */
type ProcedureCache = { definitions?: ProcedureDefinition[] | null };

function matchingProcedure(cache: ProcedureCache, row: RunRow): ProcedureDefinition | undefined {
  if (cache.definitions === undefined) {
    try {
      cache.definitions = loadBundledProcedures();
    } catch {
      cache.definitions = null;
    }
  }
  // Id and stored version must both match; another version is never substituted.
  return cache.definitions?.find(
    (d) => d.id === row.procedure_id && String(d.version) === String(row.procedure_version),
  );
}

function toParticipation(rows: Array<{ run_id: string; actor: string }>): SeatParticipation {
  const byActor = new Map<string, Set<string>>();
  for (const { run_id, actor } of rows) {
    const subRuns = byActor.get(actor) ?? new Set<string>();
    subRuns.add(run_id);
    byActor.set(actor, subRuns);
  }
  return byActor;
}

/** Attaches `seats` to the views of the given rows (one participation query, one procedure load). */
function attachSeats(db: Database.Database, pairs: Array<{ row: RunRow; view: RunView }>): void {
  if (pairs.length === 0) return;
  const cache: ProcedureCache = {};
  const participation = new Map<string, Array<{ run_id: string; actor: string }>>();
  try {
    for (const entry of listActorParticipation(db, [...new Set(pairs.map((p) => p.row.id))])) {
      const list = participation.get(entry.parent_run_id) ?? [];
      list.push(entry);
      participation.set(entry.parent_run_id, list);
    }
  } catch {
    // Seat enrichment never breaks a read.
  }
  for (const { row, view } of pairs) {
    const roles = matchingProcedure(cache, row)?.roles;
    view.seats = projectSeats(roles, toParticipation(participation.get(row.id) ?? []));
  }
}

/** Views of the given rows, with spend and seats; one spend query, one seat query, and one procedure load. */
function buildViews(db: Database.Database, rows: RunRow[], registry: LaunchRegistry): RunView[] {
  const spends = sumRunSpends(
    db,
    rows.map((row) => row.id),
  );
  const pairs = rows.map((row) => {
    const view = toRunView(row, registry);
    view.spend_usd = spends.get(row.id) ?? 0;
    return { row, view };
  });
  attachSeats(db, pairs);
  return pairs.map((p) => p.view);
}

function requireRunRow(db: Database.Database, runId: string): RunRow {
  const row = getRunById(db, runId);
  if (!row) throw new ServiceError('not_found', `Run not found: ${runId}`);
  return row;
}

export function getRunView(
  db: Database.Database,
  runId: string,
  registry: LaunchRegistry,
): RunView {
  return buildViews(db, [requireRunRow(db, runId)], registry)[0];
}

export function listCaseRuns(
  db: Database.Database,
  caseId: string,
  registry: LaunchRegistry,
): RunView[] {
  if (!getCaseById(db, caseId)) throw new ServiceError('not_found', `Case not found: ${caseId}`);
  return buildViews(db, listTopLevelRunRows(db, caseId), registry);
}

function readPenalPart(runId: string, json: unknown): OutcomeView['penal_part'] {
  if (!json) return null;
  const value = parseStoredRunJson(runId, 'penal outcome', String(json));
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.hasOwn(value, 'strict_v2_civil_part')
  ) {
    const { strict_v2_civil_part: _civil, ...penal } = value as Record<string, unknown>;
    return Object.keys(penal).length ? (penal as OutcomeView['penal_part']) : null;
  }
  return value as OutcomeView['penal_part'];
}

const CLASSIFIED: readonly string[] = ['favourable', 'partial', 'unfavourable'];

/** The stored claim-oriented label as the case's side sees it; `not_applicable` stays as stored. */
function labelForSide(stored: string, role: CaseRole): string {
  return CLASSIFIED.includes(stored) ? outcomeForRole(stored as ClassifiedOutcome, role) : stored;
}

/** The run's outcomes, each labelled for the case's side. The one place run reads orient labels. */
export function listOutcomes(db: Database.Database, runId: string): OutcomeView[] {
  const caseId = getRunById(db, runId)?.case_id;
  const role = (caseId && getCaseById(db, caseId)?.role) || 'attore';
  return listOutcomeRows(db, runId).map((row) => ({
    id: String(row.id),
    procedure_id: String(row.procedure_id),
    normalized_outcome: labelForSide(String(row.normalized_outcome), role),
    fatti: String(row.fatti),
    diritto: String(row.diritto),
    motivazione: String(row.motivazione),
    dispositivo: String(row.dispositivo),
    penal_part: readPenalPart(runId, row.penal_outcome_json),
    total_spend_usd: Number(row.total_spend_usd),
    labelled_simulata: true,
  }));
}

// ─── Transcripts ─────────────────────────────────────────────────────────────

function toTranscriptEntry(row: Transcript): TranscriptEntry {
  return {
    id: row.id,
    run_id: row.run_id,
    sequence: row.sequence_number,
    actor: row.actor,
    act_type: row.act_type,
    content: row.content,
    is_ai_generated: row.is_ai_generated,
    phase_id: row.phase_id,
    turn_act: row.turn_act,
    timestamp: row.timestamp,
    seat: row.actor,
  };
}

export function transcriptRowsForRun(db: Database.Database, runId: string): Transcript[] {
  return listTranscriptRowsForRun(db, runId);
}

export function listRunTranscript(
  db: Database.Database,
  runId: string,
  limit: number,
  offset: number,
): TranscriptEntry[] {
  return listTranscriptPage(db, runId, limit, offset).map(toTranscriptEntry);
}

export function listRunTranscriptSince(
  db: Database.Database,
  runId: string,
  after: number,
  limit: number,
): TranscriptPage {
  const rows = listTranscriptRowsSince(db, runId, after, limit);
  const next = rows.length > 0 ? Number(rows[rows.length - 1].cursor) : after;
  return { entries: rows.map(toTranscriptEntry), next_after: next };
}

export function countRunTranscript(db: Database.Database, runId: string): number {
  return countTranscriptRows(db, runId);
}

function resultsFor(db: Database.Database, runId: string, run: RunView): RunResults {
  return {
    run,
    outcomes: listOutcomes(db, runId),
    transcript_count: countRunTranscript(db, runId),
    total_spend_usd: run.spend_usd,
  };
}

export function getRunResults(
  db: Database.Database,
  runId: string,
  registry: LaunchRegistry,
): RunResults {
  return resultsFor(db, runId, getRunView(db, runId, registry));
}

export function compareRuns(
  db: Database.Database,
  leftId: string,
  rightId: string,
  registry: LaunchRegistry,
): RunComparison {
  const rows = [requireRunRow(db, leftId), requireRunRow(db, rightId)];
  const [left, right] = buildViews(db, rows, registry);
  return { left: resultsFor(db, leftId, left), right: resultsFor(db, rightId, right) };
}
