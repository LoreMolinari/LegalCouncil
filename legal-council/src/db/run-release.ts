/**
 * Release the reservation of a strict-v2 run whose processes are gone. The run ends `errored` and
 * its whole cap counts as spent, because the provider may have charged for a call that never
 * reported back. Strict evidence is only appended to, never changed.
 */

import Database from 'better-sqlite3';
import { insertConservativeCharge } from './cost-events.js';
import { ownerPidIsProvablyDead } from './process-liveness.js';
import { forgetReleaseActivity, releaseActivity } from './run-release-activity.js';
import { sumRunSpends } from './run-reads.js';
import { decodeCanonicalBlob } from './strict-v2-canonical.js';
import { strictV2Write } from './strict-v2-connection.js';
import { fenceStrictV2DeadOwnerInTransaction } from './strict-v2-dead-owner-recovery.js';
import { hasPrototypeStrictRecords, strictV2SchemaIsUnsafe } from './strict-v2-legacy-isolation.js';
import { abandonStrictV2PrespawnInTransaction } from './strict-v2-prespawn-abandon.js';
import { claimStrictV2Roots, releaseStrictV2Roots } from './strict-v2-root-claims.js';
import { appendStrictV2Release, strictV2ReservationReleased } from './strict-v2-root-event.js';
import type { RunStatus } from './types.js';

export type ReleaseRefusal =
  | { reason: 'not_found' | 'already_released' | 'launching' | 'legacy' | 'unsafe_evidence' }
  | { reason: 'sub_run'; parentId: string }
  | { reason: 'not_running'; status: RunStatus }
  | { reason: 'process_alive_or_unknown' | 'claimed' | 'recent' | 'clock_unclear' };

export interface ReleaseAmounts {
  capUsd: number;
  recordedSpendUsd: number;
  /** Added so that the run counts its full cap; 0 when the recorded spend already reaches it. */
  conservativeChargeUsd: number;
}

type ReleaseCheck = { ok: true; amounts: ReleaseAmounts } | ({ ok: false } & ReleaseRefusal);

interface ReleaseContext {
  isLaunching: (runId: string) => boolean;
  /** Milliseconds since the epoch. */
  now: number;
}

interface RootRow {
  status: RunStatus;
  parent_run_id: string | null;
  owner_pid: number | null;
  cost_cap_usd: number;
}

interface StrictRow {
  full_cap: number;
  active_generation: number;
  state: string;
}

/** The stored attempt does not fit the run, so it cannot be closed. Nothing is written. */
class InconsistentAttempt extends Error {}

function refuse(refusal: ReleaseRefusal): ReleaseCheck {
  return { ok: false, ...refusal };
}

/** Check without releasing. It takes the write lock, because an unclear clock is noted. */
export function checkRunRelease(
  db: Database.Database,
  runId: string,
  context: ReleaseContext,
): ReleaseCheck {
  return whenUnlocked(() => strictV2Write(db, () => check(db, runId, context)));
}

/** Another writer that keeps the database locked, such as a settlement, is a reason to wait. */
function whenUnlocked(run: () => ReleaseCheck): ReleaseCheck {
  try {
    return run();
  } catch (error) {
    if (error instanceof Database.SqliteError && error.code === 'SQLITE_BUSY')
      return refuse({ reason: 'claimed' });
    throw error;
  }
}

/**
 * Release under the execution and parent claim, with every condition checked again in the one
 * immediate transaction that writes.
 */
export function releaseRunReservation(
  db: Database.Database,
  runId: string,
  message: string,
  context: ReleaseContext,
): ReleaseCheck {
  // Taking a claim leaves a lock file behind, so an id that cannot be released takes none.
  const before = checkRunRelease(db, runId, context);
  if (!before.ok) return before;
  const claims = claimStrictV2Roots(db, [runId]);
  if (!claims?.length) return refuse({ reason: 'claimed' });
  try {
    return whenUnlocked(() =>
      strictV2Write(db, () => {
        const checked = check(db, runId, context);
        if (!checked.ok) return checked;
        write(db, runId, message, checked.amounts, new Date(context.now).toISOString());
        for (const claim of claims) claim.assertHeld();
        return checked;
      }),
    );
  } catch (error) {
    if (error instanceof InconsistentAttempt) return refuse({ reason: 'unsafe_evidence' });
    throw error;
  } finally {
    releaseStrictV2Roots(claims);
  }
}

function check(db: Database.Database, runId: string, context: ReleaseContext): ReleaseCheck {
  const root = db
    .prepare('SELECT status, parent_run_id, owner_pid, cost_cap_usd FROM main.runs WHERE id = ?')
    .get(runId) as RootRow | undefined;
  if (!root) return refuse({ reason: 'not_found' });
  if (root.parent_run_id !== null)
    return refuse({ reason: 'sub_run', parentId: root.parent_run_id });
  if (strictV2SchemaIsUnsafe(db)) return refuse({ reason: 'unsafe_evidence' });
  if (strictV2ReservationReleased(db, runId)) return refuse({ reason: 'already_released' });
  if (root.status !== 'running') return refuse({ reason: 'not_running', status: root.status });
  if (context.isLaunching(runId)) return refuse({ reason: 'launching' });
  const strict = readStrictRoot(db, runId);
  if (!strict || hasPrototypeStrictRecords(db, [runId])) return refuse({ reason: 'legacy' });
  if (!processesAreDead(db, runId, root, strict))
    return refuse({ reason: 'process_alive_or_unknown' });
  const recordedSpendUsd = sumRunSpends(db, [runId]).get(runId) ?? 0;
  const capUsd = root.cost_cap_usd;
  if (capUsd !== strict.full_cap || !(capUsd > 0) || !(recordedSpendUsd >= 0))
    return refuse({ reason: 'unsafe_evidence' });
  const activity = releaseActivity(db, runId, context.now);
  if (activity !== 'quiet') return refuse({ reason: activity });
  const conservativeChargeUsd = Math.max(0, capUsd - recordedSpendUsd);
  return { ok: true, amounts: { capUsd, recordedSpendUsd, conservativeChargeUsd } };
}

function readStrictRoot(db: Database.Database, runId: string): StrictRow | undefined {
  return db
    .prepare(
      `SELECT root.full_cap, root.active_generation, attempt.state
       FROM main.strict_v2_roots root JOIN main.strict_v2_attempts attempt
         ON attempt.root_id = root.root_id AND attempt.generation = root.active_generation
       WHERE root.root_id = ?`,
    )
    .get(runId) as StrictRow | undefined;
}

/**
 * Only the owner and the workers can send a call, and every worker records its PID before it can.
 * The supervisor's PID is not recorded; it never sends. An attempt without a worker has no owner
 * by design: closing it stops a late worker from binding. Any other missing owner is unknown.
 */
function processesAreDead(
  db: Database.Database,
  runId: string,
  root: RootRow,
  strict: StrictRow,
): boolean {
  const workerless = strict.state === 'unbound' || strict.state === 'abandoned';
  if (root.owner_pid === null ? !workerless : !ownerPidIsProvablyDead(root.owner_pid)) return false;
  const workers = db
    .prepare(
      `SELECT worker_pid FROM main.strict_v2_attempts WHERE root_id = @root AND worker_pid IS NOT NULL
       UNION SELECT worker_pid FROM main.strict_v2_spawn_capability_bindings WHERE root_id = @root`,
    )
    .pluck()
    .all({ root: runId }) as number[];
  return workers.length > 0 && workers.every(ownerPidIsProvablyDead);
}

function write(
  db: Database.Database,
  runId: string,
  message: string,
  amounts: ReleaseAmounts,
  at: string,
): void {
  closeAttempt(db, runId);
  appendStrictV2Release(db, runId, { ...amounts }, at);
  if (amounts.conservativeChargeUsd > 0)
    insertConservativeCharge(db, runId, amounts.conservativeChargeUsd, at);
  endChildren(db, runId, message, at);
  const ended = db
    .prepare(
      `UPDATE main.runs SET status = 'errored', completed_at = ?, error_message = ?
       WHERE id = ? AND parent_run_id IS NULL AND status = 'running'`,
    )
    .run(at, message, runId);
  if (ended.changes !== 1) throw new Error('Run release conflict');
  forgetReleaseActivity(db, runId);
}

/** End a live attempt as crash recovery does, so that the case can be edited and deleted. */
function closeAttempt(db: Database.Database, runId: string): void {
  const strict = readStrictRoot(db, runId)!;
  if (strict.state === 'unbound') {
    try {
      abandonStrictV2PrespawnInTransaction(db, runId, strict.active_generation);
    } catch (cause) {
      if (cause instanceof Database.SqliteError) throw cause;
      throw new InconsistentAttempt('Run release could not abandon the attempt', { cause });
    }
  } else if (
    (strict.state === 'active' || strict.state === 'draining') &&
    !fenceStrictV2DeadOwnerInTransaction(db, runId)
  )
    throw new InconsistentAttempt('Run release could not close the attempt');
}

/** A sub-run that recorded its ruling keeps the status it reached; the others end errored. */
function endChildren(db: Database.Database, runId: string, message: string, at: string): void {
  const children = db
    .prepare(
      `SELECT run.id, cp.checkpoint_bytes AS bytes, cp.checkpoint_sha256 AS sha
       FROM main.runs run LEFT JOIN main.strict_v2_checkpoints cp ON cp.child_id = run.id
       WHERE run.parent_run_id = ? AND run.status IN ('pending', 'running')`,
    )
    .all(runId) as Array<{ id: string; bytes: Buffer | null; sha: string }>;
  const end = db.prepare(
    'UPDATE main.runs SET status = ?, completed_at = ?, error_message = ? WHERE id = ?',
  );
  for (const child of children) {
    const reached = child.bytes && reachedStatus(child.bytes, child.sha);
    end.run(reached ?? 'errored', at, reached ? null : message, child.id);
  }
}

function reachedStatus(bytes: Buffer, sha: string): RunStatus | null {
  try {
    const checkpoint = decodeCanonicalBlob(bytes, sha) as {
      terminal?: { status?: RunStatus } | null;
    };
    const status = checkpoint.terminal?.status;
    return status === 'completed' || status === 'stopped' || status === 'stopped_at_cap'
      ? status
      : null;
  } catch {
    return null;
  }
}
