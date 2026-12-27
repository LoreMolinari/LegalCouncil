/**
 * Read queries behind the run views: run rows, outcomes, live spend and the
 * transcript pages of a run and its sub-runs. Sub-run ids are `<run>-<n>`, so
 * scoped queries match the parent id and its GLOB prefix.
 */

import Database from 'better-sqlite3';
import { RUN_COLUMNS, toRun, type RunRow } from './runs.js';
import { TRANSCRIPT_COLUMNS, toTranscript, type TranscriptRow } from './transcripts.js';
import type { Run, Transcript } from './types.js';
import { isoTimestamp } from './utils.js';

const TRANSCRIPT_SCOPE = '(run_id = ? OR run_id GLOB ?)';
// Sub-run ids share the parent's prefix, so ordering by length first sorts '<run>-2' before '<run>-10'.
const SUB_RUN_ORDER = 'ORDER BY length(run_id), run_id, sequence_number';
const OUTCOME_COLUMNS =
  'id, run_id, procedure_id, fatti, diritto, motivazione, dispositivo, normalized_outcome, penal_outcome_json, total_spend_usd, generated_at';

/** A `run_outcomes` row as SQLite returns it. */
interface OutcomeRow {
  id: string;
  run_id: string;
  procedure_id: string;
  fatti: string;
  diritto: string;
  motivazione: string;
  dispositivo: string;
  normalized_outcome: string;
  penal_outcome_json: string | null;
  total_spend_usd: number;
  generated_at: string;
}

/** Escapes GLOB metacharacters so a run id matches literally. */
function globEscape(value: string): string {
  return value.replace(/[*?[]/g, (c) => `[${c}]`);
}

function scope(runId: string): [string, string] {
  return [runId, `${globEscape(runId)}-*`];
}

/** Top-level (non sub-) runs of a case, newest first. */
export function listTopLevelRunRows(db: Database.Database, caseId: string): Run[] {
  const rows = db
    .prepare(
      `SELECT ${RUN_COLUMNS} FROM runs WHERE case_id = ? AND parent_run_id IS NULL ORDER BY julianday(created_at) DESC`,
    )
    .all(caseId) as RunRow[];
  return rows.map(toRun);
}

/** Batched spend lookup for multiple top-level runs in one query. Per-child cost events take precedence over legacy outcome-only spend. */
export function sumRunSpends(
  db: Database.Database,
  parentRunIds: readonly string[],
): Map<string, number> {
  const result = new Map<string, number>();
  const uniqueIds = [...new Set(parentRunIds)];
  if (uniqueIds.length === 0) return result;
  for (const id of uniqueIds) result.set(id, 0);
  const marks = uniqueIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `
    WITH ids AS (
      SELECT id AS root_id, id AS member_id FROM runs WHERE id IN (${marks})
      UNION
      SELECT parent_run_id AS root_id, id AS member_id FROM runs WHERE parent_run_id IN (${marks})
      UNION
      SELECT run_id AS root_id, id AS member_id FROM run_outcomes WHERE run_id IN (${marks})
    ), events AS (
      SELECT run_id, SUM(cost_usd) AS total FROM cost_events
      WHERE run_id IN (SELECT member_id FROM ids) GROUP BY run_id
    ), outcomes AS (
      SELECT run_id, id, SUM(total_spend_usd) AS total FROM run_outcomes
      WHERE run_id IN (${marks}) GROUP BY run_id, id
    )
    SELECT ids.root_id AS root_id,
           COALESCE(SUM(COALESCE(events.total, outcomes.total, 0)), 0) AS total
      FROM ids
      LEFT JOIN events ON events.run_id = ids.member_id
      LEFT JOIN outcomes ON outcomes.run_id = ids.root_id AND outcomes.id = ids.member_id
     GROUP BY ids.root_id
  `,
    )
    .all(...uniqueIds, ...uniqueIds, ...uniqueIds, ...uniqueIds) as Array<{
    root_id: string;
    total: number;
  }>;
  for (const row of rows) result.set(row.root_id, Number(row.total));
  return result;
}

/** Outcome rows of exactly this run id, in sub-run order. */
export function listOutcomeRows(db: Database.Database, runId: string): OutcomeRow[] {
  const rows = db
    .prepare(`SELECT ${OUTCOME_COLUMNS} FROM run_outcomes WHERE run_id = ? ORDER BY length(id), id`)
    .all(runId) as OutcomeRow[];
  return rows.map((row) => ({ ...row, generated_at: isoTimestamp(row.generated_at) }));
}

/** Transcript rows of a parent run and its sub-runs, in order. */
export function listTranscriptRowsForRun(db: Database.Database, runId: string): Transcript[] {
  const rows = db
    .prepare(
      `SELECT ${TRANSCRIPT_COLUMNS} FROM transcripts WHERE ${TRANSCRIPT_SCOPE} ${SUB_RUN_ORDER}`,
    )
    .all(...scope(runId)) as TranscriptRow[];
  return rows.map(toTranscript);
}

/** One page of transcript rows, in sub-run order. */
export function listTranscriptPage(
  db: Database.Database,
  runId: string,
  limit: number,
  offset: number,
): Transcript[] {
  const rows = db
    .prepare(
      `SELECT ${TRANSCRIPT_COLUMNS} FROM transcripts WHERE ${TRANSCRIPT_SCOPE} ${SUB_RUN_ORDER} LIMIT ? OFFSET ?`,
    )
    .all(...scope(runId), limit, offset) as TranscriptRow[];
  return rows.map(toTranscript);
}

/** Transcript rows with rowid > after, in write order, for live polling. `cursor` is the rowid. */
export function listTranscriptRowsSince(
  db: Database.Database,
  runId: string,
  after: number,
  limit: number,
): Array<Transcript & { cursor: number }> {
  const rows = db
    .prepare(
      `SELECT rowid AS cursor, ${TRANSCRIPT_COLUMNS} FROM transcripts WHERE ${TRANSCRIPT_SCOPE} AND rowid > ? ORDER BY rowid LIMIT ?`,
    )
    .all(...scope(runId), after, limit) as Array<TranscriptRow & { cursor: number }>;
  return rows.map((row) => ({ ...toTranscript(row), cursor: row.cursor }));
}

/** Number of transcript rows of the run and its sub-runs. */
export function countTranscriptRows(db: Database.Database, runId: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM transcripts WHERE ${TRANSCRIPT_SCOPE}`)
    .get(...scope(runId)) as { n: number };
  return row.n;
}

/** One distinct (sub-run, actor) pair of a parent run's transcript. */
interface ActorParticipationRow {
  parent_run_id: string;
  run_id: string;
  actor: string;
}

/**
 * Distinct (sub-run, actor) pairs of each given parent run, without loading entry content.
 * Covers the whole stored transcript, so it does not depend on pages. One query serves any
 * number of parent runs (list and compare responses).
 */
export function listActorParticipation(
  db: Database.Database,
  parentRunIds: readonly string[],
): ActorParticipationRow[] {
  if (parentRunIds.length === 0) return [];
  const marks = parentRunIds.map(() => '?').join(', ');
  return db
    .prepare(
      `SELECT DISTINCT COALESCE(r.parent_run_id, r.id) AS parent_run_id, t.run_id AS run_id, t.actor AS actor
         FROM transcripts t JOIN runs r ON r.id = t.run_id
        WHERE COALESCE(r.parent_run_id, r.id) IN (${marks})
        ORDER BY 1, 2, 3`,
    )
    .all(...parentRunIds) as ActorParticipationRow[];
}
