/**
 * CRUD operations for the `runs` table.
 * A run represents one execution of the simulated process.
 */

import Database from 'better-sqlite3';
import { Run, RunInsert, RunUpdate, RunStatus } from './types.js';
import { generateUuid, isoTimestamp, nowIso, updateRow } from './utils.js';
import { hasDurableRootsTable } from './legacy-durable-recovery.js';
import { legacyWrite } from './legacy-write-guard.js';

/**
 * Create a new run.
 */
export function createRun(db: Database.Database, input: RunInsert): Run {
  const id = input.id ?? generateUuid();
  return legacyWrite(db, [id], () => {
    const now = nowIso();
    db.prepare(
      `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
        status, started_at, completed_at, profile_json, cost_estimate_usd, cost_cap_usd, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
    ).run(
      id,
      input.case_id,
      input.procedure_id,
      input.procedure_version,
      input.n_runs,
      input.axes_json,
      input.pending ? 'pending' : 'running',
      input.pending?.profile_json ?? '{}',
      input.pending?.cost_estimate_usd ?? 0,
      input.pending?.cost_cap_usd ?? 0,
      now,
    );

    return getRunById(db, id)!;
  });
}

/** Every column of a run row, in the order `toRun` reads them. */
export const RUN_COLUMNS = `id, case_id, procedure_id, procedure_version, n_runs, axes_json, status,
  started_at, completed_at, parent_run_id, created_at, profile_json, cost_estimate_usd, cost_cap_usd,
  error_message, owner_pid, heartbeat_at`;

/** A `runs` row as SQLite returns it. */
export interface RunRow {
  id: string;
  case_id: string;
  procedure_id: string;
  procedure_version: string;
  n_runs: number;
  axes_json: string;
  status: RunStatus;
  started_at: string | null;
  completed_at: string | null;
  parent_run_id: string | null;
  created_at: string;
  profile_json: string;
  cost_estimate_usd: number;
  cost_cap_usd: number;
  error_message: string | null;
  owner_pid: number | null;
  heartbeat_at: string | null;
}

/** The one mapper from a stored run row to a Run. */
export function toRun(row: RunRow): Run {
  return {
    id: row.id,
    case_id: row.case_id,
    procedure_id: row.procedure_id,
    procedure_version: row.procedure_version,
    n_runs: row.n_runs,
    axes_json: row.axes_json,
    status: row.status,
    started_at: isoTimestamp(row.started_at),
    completed_at: isoTimestamp(row.completed_at),
    parent_run_id: row.parent_run_id,
    created_at: isoTimestamp(row.created_at),
    profile_json: row.profile_json,
    cost_estimate_usd: row.cost_estimate_usd,
    cost_cap_usd: row.cost_cap_usd,
    error_message: row.error_message,
    owner_pid: row.owner_pid,
    // Kept as stored: recovery compares it with the stored value to detect a live owner.
    heartbeat_at: row.heartbeat_at,
  };
}

/**
 * Get a run by ID.
 */
export function getRunById(db: Database.Database, id: string): Run | undefined {
  const row = db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`).get(id) as
    RunRow | undefined;
  return row ? toRun(row) : undefined;
}

/**
 * List runs for a case, optionally filtered by status.
 */
export function listRuns(
  db: Database.Database,
  caseId: string,
  options: { status?: RunStatus } = {},
): Run[] {
  let sql = `SELECT ${RUN_COLUMNS} FROM runs WHERE case_id = ?`;
  const params: (string | number)[] = [caseId];

  if (options.status) {
    sql += ' AND status = ?';
    params.push(options.status);
  }

  sql += ' ORDER BY julianday(created_at) DESC';

  return (db.prepare(sql).all(...params) as RunRow[]).map(toRun);
}

/**
 * Update a run (status, timestamps, axes).
 */
export function updateRun(db: Database.Database, id: string, input: RunUpdate): Run | undefined {
  return legacyWrite(db, [id], () => {
    if (!getRunById(db, id)) return undefined;
    updateRow(
      db,
      'runs',
      { column: 'id', value: id },
      {
        status: input.status,
        started_at: input.started_at,
        completed_at: input.completed_at,
        axes_json: input.axes_json,
        profile_json: input.profile_json,
        cost_estimate_usd: input.cost_estimate_usd,
        cost_cap_usd: input.cost_cap_usd,
        error_message: input.error_message,
        owner_pid: input.owner_pid,
        heartbeat_at: input.heartbeat_at,
      },
    );
    return getRunById(db, id);
  });
}

// ─── Coordinator helpers (SQL extracted from run-coordinator.ts) ──────────────

interface StoredSetup {
  profile_json: string;
  cost_estimate_usd: number;
  cost_cap_usd: number;
}

/**
 * Read the stored setup for a run.
 * The coordinator originally had this as a raw `.prepare()` call.
 */
export function getStoredSetup(db: Database.Database, runId: string): StoredSetup {
  return db
    .prepare('SELECT profile_json, cost_estimate_usd, cost_cap_usd FROM runs WHERE id = ?')
    .get(runId) as StoredSetup;
}

/** Child rows of exactly this root, ordered by id. */
export function listChildRuns(db: Database.Database, parentRunId: string): Run[] {
  return (
    db
      .prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE parent_run_id = ? ORDER BY id`)
      .all(parentRunId) as RunRow[]
  ).map(toRun);
}

export { sumRunningCaps } from './running-caps.js';

/**
 * Delete all child runs of a parent and insert new ones.
 * Returns the number of children inserted.
 */
export function replaceChildRuns(
  db: Database.Database,
  parentRunId: string,
  childSpecs: Array<{
    id: string;
    case_id: string;
    procedure_id: string;
    procedure_version: string;
    axes_json: string;
    started_at: string;
    profile_json: string;
    cost_estimate_usd: number;
    cost_cap_usd: number;
    parent_run_id: string;
  }>,
): number {
  return legacyWrite(
    db,
    [parentRunId, ...childSpecs.flatMap((s) => [s.id, s.parent_run_id])],
    () => {
      db.prepare('DELETE FROM runs WHERE parent_run_id = ?').run(parentRunId);
      const insertChild = db.prepare(
        `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json, status, started_at,
       profile_json, cost_estimate_usd, cost_cap_usd, parent_run_id, created_at)
     VALUES (?, ?, ?, ?, 1, ?, 'running', ?, ?, ?, ?, ?, ?)`,
      );
      for (const spec of childSpecs) {
        insertChild.run(
          spec.id,
          spec.case_id,
          spec.procedure_id,
          spec.procedure_version,
          spec.axes_json,
          spec.started_at,
          spec.profile_json,
          spec.cost_estimate_usd,
          spec.cost_cap_usd,
          spec.parent_run_id,
          nowIso(),
        );
      }
      return childSpecs.length;
    },
  );
}

/**
 * Set owner PID and cost cap for a run.
 * Called after child runs are created.
 */
export function setOwnerAndCap(
  db: Database.Database,
  runId: string,
  pid: number,
  cap: number,
): void {
  legacyWrite(db, [runId], () => {
    db.prepare(
      'UPDATE runs SET owner_pid = ?, cost_cap_usd = ?, heartbeat_at = ? WHERE id = ?',
    ).run(pid, cap, nowIso(), runId);
  });
}

/**
 * Refresh the heartbeat for a run.
 * Called by the coordinator's beat() helper.
 */
export function refreshHeartbeat(db: Database.Database, runId: string): void {
  legacyWrite(db, [runId], () => {
    db.prepare('UPDATE runs SET heartbeat_at = ? WHERE id = ?').run(nowIso(), runId);
  });
}

interface OutcomeInsert {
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

/** One stored outcome row, as the insights aggregator reads it. */
interface StoredOutcome {
  /** Raw label from the database; the caller narrows it. */
  normalized_outcome: string;
  dispositivo: string;
  fatti: string;
  diritto: string;
  total_spend_usd: number;
}

export function getStoredOutcome(db: Database.Database, runId: string): StoredOutcome | undefined {
  return db
    .prepare(
      'SELECT normalized_outcome, dispositivo, fatti, diritto, total_spend_usd FROM run_outcomes WHERE id = ?',
    )
    .get(runId) as StoredOutcome | undefined;
}

/** Insert outcomes for a batch of run results (with upsert on conflict). */
export function insertOutcomes(db: Database.Database, outcomes: OutcomeInsert[]): void {
  legacyWrite(
    db,
    outcomes.flatMap((o) => [o.id, o.run_id]),
    () => {
      const existing = db.prepare('SELECT run_id FROM run_outcomes WHERE id = ?').pluck();
      for (const o of outcomes) {
        const oldRunId = existing.get(o.id);
        if (typeof oldRunId === 'string') legacyWrite(db, [oldRunId], () => {});
      }
      const insert = db.prepare(
        `INSERT INTO run_outcomes (id, run_id, procedure_id, fatti, diritto, motivazione, dispositivo,
       normalized_outcome, penal_outcome_json, total_spend_usd, generated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET fatti = excluded.fatti, diritto = excluded.diritto,
       motivazione = excluded.motivazione, dispositivo = excluded.dispositivo,
       normalized_outcome = excluded.normalized_outcome, penal_outcome_json = excluded.penal_outcome_json,
       total_spend_usd = excluded.total_spend_usd, generated_at = excluded.generated_at`,
      );
      for (const o of outcomes) {
        insert.run(
          o.id,
          o.run_id,
          o.procedure_id,
          o.fatti,
          o.diritto,
          o.motivazione,
          o.dispositivo,
          o.normalized_outcome,
          o.penal_outcome_json,
          o.total_spend_usd,
          o.generated_at,
        );
      }
    },
  );
}

/**
 * Finalize a run: set its status, completion timestamp, error message,
 * and update all child sub-runs accordingly.
 * Wrapped in a transaction so it's atomic from the caller's perspective.
 * Returns the updated parent Run.
 */
export function finishRun(
  db: Database.Database,
  runId: string,
  status: RunStatus,
  errorMessage: string | null,
  results: Array<{ status?: string; error?: string | null; run_id: string }>,
  preserveCompleted = false,
): Run | undefined {
  return db
    .transaction(() => {
      return legacyWrite(db, [runId, ...results.map((r) => r.run_id)], () => {
        const completedAt = nowIso();
        updateRun(db, runId, { status, completed_at: completedAt, error_message: errorMessage });
        const completedIds = preserveCompleted
          ? new Set(
              listChildRuns(db, runId)
                .filter((child) => child.status === 'completed')
                .map((child) => child.id),
            )
          : new Set<string>();
        db.prepare(
          `UPDATE runs SET status = ?, completed_at = ?, error_message = ? WHERE parent_run_id = ?${preserveCompleted ? " AND status != 'completed'" : ''}`,
        ).run(status, completedAt, errorMessage, runId);
        const markChild = db.prepare(
          'UPDATE runs SET status = ?, error_message = ? WHERE id = ? AND parent_run_id = ?',
        );
        for (const result of results) {
          if (!completedIds.has(result.run_id))
            markChild.run(result.status ?? status, result.error ?? null, result.run_id, runId);
        }
        return getRunById(db, runId);
      });
    })
    .immediate();
}

/**
 * True when the case has a running run. Prototype durable recovery errors a dead root and quiesces its claim
 * but leaves its children as they were, as evidence; such a child has no worker and is ignored.
 */
export function hasRunningRun(db: Database.Database, caseId: string): boolean {
  const recovered = hasDurableRootsTable(db)
    ? `AND NOT EXISTS (SELECT 1 FROM main.runs p JOIN main.durable_roots d ON d.root_run_id = p.id
         WHERE p.id = r.parent_run_id AND p.parent_run_id IS NULL AND d.quiesced = 1
           AND p.status IN ('completed', 'stopped', 'stopped_at_cap', 'errored'))`
    : '';
  return !!db
    .prepare(`SELECT 1 FROM main.runs r WHERE r.case_id = ? AND r.status = 'running' ${recovered}`)
    .get(caseId);
}

/** Ids of the completed top-level (non sub-) runs of a case, oldest first. */
export function listCompletedTopLevelRunIds(db: Database.Database, caseId: string): string[] {
  return (
    db
      .prepare(
        "SELECT id FROM runs WHERE case_id = ? AND parent_run_id IS NULL AND status = 'completed' ORDER BY created_at",
      )
      .all(caseId) as Array<{ id: string }>
  ).map((r) => r.id);
}
