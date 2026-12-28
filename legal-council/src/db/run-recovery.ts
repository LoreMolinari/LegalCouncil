import type Database from 'better-sqlite3';
import { nowIso } from './utils.js';
import { hasDurableRootsTable } from './legacy-durable-recovery.js';
import { ownerPidIsProvablyDead } from './process-liveness.js';
import { hasStrictRecoveryRecords } from './strict-v2-legacy-isolation.js';

/**
 * Diagnostic snapshot of whether strict evidence or unsafe schema blocks legacy recovery.
 * This is not proof of an active fence or permission to recover: evidence may change
 * after the read. Writers must recheck under their immediate transaction, as markOrphaned does.
 */
export function isProtectedByStrictProtocol(db: Database.Database, rootId: string): boolean {
  return hasStrictRecoveryRecords(db, rootId);
}

interface RecoveryCandidate {
  id: string;
  owner_pid: number | null;
  heartbeat_at: string | null;
}

/**
 * Read running roots that may need recovery.
 * Only returns candidates where the owner PID is set and the run is not a sub-run.
 */
export function listOrphanCandidates(db: Database.Database): RecoveryCandidate[] {
  return db
    .prepare(
      `SELECT id, owner_pid, heartbeat_at FROM runs
       WHERE parent_run_id IS NULL AND status = 'running' AND owner_pid IS NOT NULL`,
    )
    .all() as RecoveryCandidate[];
}

/** Running roots with an owner and the cap each counts against the global budget. Read only. */
export function listOwnedReservations(
  db: Database.Database,
): Array<{ id: string; owner_pid: number; cost_cap_usd: number }> {
  return db
    .prepare(
      `SELECT id, owner_pid, cost_cap_usd FROM runs
       WHERE parent_run_id IS NULL AND status = 'running' AND owner_pid IS NOT NULL
       ORDER BY id`,
    )
    .all() as Array<{ id: string; owner_pid: number; cost_cap_usd: number }>;
}

/**
 * Recover only the same reservation observed by the caller, preserving completed children.
 * Conservative: only ESRCH proves absence. Invalid PIDs, missing owners, or all other
 * errors (EACCES, EPERM, etc.) retain the reservation. A strict or durable claim
 * may have appeared since the caller observed the candidate — refuse recovery.
 */
export function markOrphaned(
  db: Database.Database,
  candidate: RecoveryCandidate,
  message: string,
): boolean {
  if (!candidate) return false;
  if (db.inTransaction) return false;
  return db
    .transaction(() => {
      // A strict or durable claim may have appeared after the caller observed the candidate.
      // Strict evidence is immutable; recovery cannot overwrite it.
      if (hasStrictRecoveryRecords(db, candidate.id)) return false;
      if (
        hasDurableRootsTable(db) &&
        db.prepare('SELECT 1 FROM durable_roots WHERE root_run_id = ?').get(candidate.id)
      )
        return false;

      // Recheck under the write lock: the service's earlier liveness result can be stale.
      // Only ESRCH proves death; missing, inconsistent or uncheckable owners fail closed.
      if (!ownerPidIsProvablyDead(candidate.owner_pid)) return false;

      // Re-read the owner PID under the lock to prevent race with a new launch.
      const currentOwner = db
        .prepare('SELECT owner_pid, heartbeat_at FROM runs WHERE id = ?')
        .get(candidate.id) as { owner_pid: number | null; heartbeat_at: string | null } | undefined;
      if (!currentOwner) return false;
      if (currentOwner.owner_pid !== candidate.owner_pid) return false;
      if (currentOwner.heartbeat_at !== candidate.heartbeat_at) return false;

      const result = db
        .prepare(
          "UPDATE runs SET status = 'errored', completed_at = ?, error_message = ? WHERE id = ? AND parent_run_id IS NULL AND status = 'running' AND owner_pid IS ? AND heartbeat_at IS ?",
        )
        .run(nowIso(), message, candidate.id, candidate.owner_pid, candidate.heartbeat_at);
      if (result.changes === 0) return false;
      db.prepare(
        "UPDATE runs SET status = 'errored', completed_at = ?, error_message = ? WHERE parent_run_id = ? AND status != 'completed'",
      ).run(nowIso(), message, candidate.id);
      return true;
    })
    .immediate();
}
