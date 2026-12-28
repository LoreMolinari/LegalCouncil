/**
 * Crash recovery: a run whose owning process has gone is marked
 * errored, so it cannot hold a slot in the global budget forever. A live owner is never fenced by
 * this process, even if its heartbeat is stale; terminate a hung owner before recovery.
 */

import type Database from 'better-sqlite3';
import { listOrphanCandidates, listOwnedReservations, markOrphaned } from '../db/run-recovery.js';
import { observeDurableRecovery, markDurableOrphaned } from '../db/legacy-durable-recovery.js';
import { ownerPidIsProvablyDead } from '../db/process-liveness.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../db/strict-v2-dead-owner-recovery.js';
import type { LaunchRegistry } from './launch-registry.js';
import { recoverStrictV2UnboundAdmissions } from './strict-v2-startup-recovery.js';

/** Stored with a run that recovery marks as errored. */
const ORPHANED_RUN_MESSAGE =
  'interrupted: the process that ran this simulation stopped before it finished';

/**
 * Mark runs as errored when the process that was running them has ended. Returns the number
 * recovered. Stale heartbeats do not prove a process stopped.
 */
export function recoverOrphanedRuns(db: Database.Database, registry: LaunchRegistry): number {
  recoverStrictV2UnboundAdmissions(db, registry, ({ rootId }) => {
    process.emitWarning(
      rootId
        ? 'Strict v2 unbound recovery deferred; reservation remains held'
        : 'Strict v2 unbound recovery discovery unavailable',
    );
  });
  const rows = listOrphanCandidates(db);
  let recovered = 0;
  for (const row of rows) {
    if (registry.has(row.id)) continue;
    const strict = observeStrictV2DeadOwner(db, row.id);
    if (strict) {
      recoverStrictV2DeadOwner(db, strict);
      continue;
    }
    const durable = observeDurableRecovery(db, row.id);
    if (durable) {
      if (markDurableOrphaned(db, durable, ORPHANED_RUN_MESSAGE)) recovered += 1;
      continue;
    }
    // Unknown owners cannot be proved dead. PID reuse may conservatively delay recovery.
    if (!ownerPidIsProvablyDead(row.owner_pid)) continue;
    if (markOrphaned(db, row, ORPHANED_RUN_MESSAGE)) recovered += 1;
  }
  return recovered;
}

/**
 * Runs that still hold their reservation although the process that ran them has ended: recovery
 * kept them on purpose, because a provider may have charged for a call that never reported back.
 * Read only: nothing here releases a reservation or changes a status. Run id and cap only.
 */
export function retainedReservations(
  db: Database.Database,
  registry: LaunchRegistry,
): Array<{ run_id: string; cost_cap_usd: number }> {
  return listOwnedReservations(db)
    .filter((run) => !registry.has(run.id) && ownerPidIsProvablyDead(run.owner_pid))
    .map((run) => ({ run_id: run.id, cost_cap_usd: run.cost_cap_usd }));
}
