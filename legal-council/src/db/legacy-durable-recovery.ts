import type Database from 'better-sqlite3';
import { nowIso } from './utils.js';
import { hasStrictRecoveryRecords } from './strict-v2-legacy-isolation.js';
import { ownerPidIsProvablyDead } from './process-liveness.js';

interface DurableRecoveryCandidate {
  id: string;
  owner_pid: number | null;
  heartbeat_at: string | null;
  epoch: number;
  owner_id: string | null;
  durable_pid: number | null;
  quiesced: number;
}

function hasTable(db: Database.Database, name: string): boolean {
  return !!db
    .prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
}

/** The proposed schema is not installed on ordinary databases. */
export function hasDurableRootsTable(db: Database.Database): boolean {
  return hasTable(db, 'durable_roots');
}

/** Observe the run and its durable claim together; malformed claims still count as durable. */
export function observeDurableRecovery(
  db: Database.Database,
  id: string,
): DurableRecoveryCandidate | null {
  if (!hasDurableRootsTable(db)) return null;
  return (
    (db
      .prepare(
        `SELECT r.id, r.owner_pid, r.heartbeat_at, d.epoch, d.owner_id,
    d.owner_pid AS durable_pid, d.quiesced FROM runs r JOIN durable_roots d ON d.root_run_id = r.id
    WHERE r.id = ? AND r.parent_run_id IS NULL AND r.status = 'running'`,
      )
      .get(id) as DurableRecoveryCandidate | undefined) ?? null
  );
}

function ownerIsProvablyDead(observed: DurableRecoveryCandidate): boolean {
  if (
    !Number.isSafeInteger(observed.epoch) ||
    observed.epoch < 1 ||
    typeof observed.owner_id !== 'string' ||
    !observed.owner_id ||
    observed.owner_id.trim() !== observed.owner_id ||
    !Number.isSafeInteger(observed.owner_pid) ||
    observed.owner_pid === null ||
    observed.owner_pid <= 0 ||
    observed.durable_pid !== observed.owner_pid ||
    observed.quiesced !== 0
  )
    return false;
  return ownerPidIsProvablyDead(observed.owner_pid);
}

/** Recheck death and the entire observed lease under the same immediate write lock.
 * Only ESRCH proves death; missing, inconsistent or uncheckable owners fail closed. */
export function markDurableOrphaned(
  db: Database.Database,
  observed: DurableRecoveryCandidate,
  message: string,
): boolean {
  if (db.inTransaction) return false;
  return db
    .transaction(() => {
      if (
        !hasDurableRootsTable(db) ||
        hasStrictRecoveryRecords(db, observed.id) ||
        !ownerIsProvablyDead(observed)
      )
        return false;
      const changed = db
        .prepare(
          `UPDATE runs SET status = 'errored', completed_at = ?, error_message = ?
      WHERE id = ? AND parent_run_id IS NULL AND status = 'running' AND owner_pid IS ? AND heartbeat_at IS ?
      AND EXISTS (SELECT 1 FROM durable_roots d WHERE d.root_run_id = runs.id
        AND d.epoch = ? AND d.owner_id IS ? AND d.owner_pid IS ? AND d.quiesced = ?)`,
        )
        .run(
          nowIso(),
          message,
          observed.id,
          observed.owner_pid,
          observed.heartbeat_at,
          observed.epoch,
          observed.owner_id,
          observed.durable_pid,
          observed.quiesced,
        ).changes;
      if (changed !== 1) return false;
      const settled = db
        .prepare(
          'UPDATE durable_roots SET quiesced = 1 WHERE root_run_id = ? AND epoch = ? AND owner_id IS ? AND owner_pid IS ? AND quiesced = ?',
        )
        .run(
          observed.id,
          observed.epoch,
          observed.owner_id,
          observed.durable_pid,
          observed.quiesced,
        );
      if (settled.changes !== 1) throw new Error('Durable recovery fence update failed');
      return true;
    })
    .immediate();
}
