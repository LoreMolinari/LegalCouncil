import type Database from 'better-sqlite3';
import type { StrictWorkerIdentity } from '../types/strict-worker-contract.js';
import type { StrictV2Compatibility } from '../types/strict-v2-history.js';
import type { StrictV2PersistedGenerationPricingContract } from '../types/strict-v2-replay-contract.js';
import type {
  ActorResult,
  ChildCheckpoint,
  ChildTerminal,
  MachineCheckpoint,
  OpenTurn,
  Write,
} from '../types/run-store.js';
import { appendStrictV2Event } from './strict-v2-journal.js';
import { assertStrictV2Transaction, strictV2Write } from './strict-v2-connection.js';
import { canonicalJsonSha256, decodeCanonicalBlob } from './strict-v2-canonical.js';

export interface AdapterOpts {
  db: Database.Database;
  generation: number;
  processIdentity: string;
  handshakeNonceId: string;
  /** Additional cost-cap guard. The persisted family cap is always checked first;
   *  return null or a non-positive value to block dispatch. */
  costGuard?: (rootId: string) => number | null;
  /** Experimental enforcement only; the caller must independently establish the bound. */
  requireDispatchBound?: boolean;
  /** Experimental, trusted pricing replay for actor settlement; not execution authority. */
  settlementPricing?: {
    compatibility: StrictV2Compatibility;
    contract: StrictV2PersistedGenerationPricingContract;
  };
}

export function makeNextCheckpoint(
  cp: ChildCheckpoint,
  openTurn: OpenTurn | null,
  machine: MachineCheckpoint,
  terminal: ChildTerminal | null,
): ChildCheckpoint {
  return {
    version: 1,
    childId: cp.childId,
    revision: cp.revision + 1,
    machine,
    openTurn,
    terminal,
  };
}

export function makeUpdatedActors(
  actors: OpenTurn['actors'],
  index: number,
  state: 'dispatched' | 'succeeded' | 'uncertain',
  callId: string,
  result?: ActorResult,
  costComplete?: boolean,
  error?: string,
): OpenTurn['actors'] {
  const actor = actors[index];
  if (!actor || !callId) throw new Error('Invalid actor or call ID');
  if (state === 'dispatched') {
    if (
      actor.progress.state !== 'pending' ||
      actors
        .slice(0, index)
        .some(({ progress }) => progress.state !== 'succeeded' || !progress.costComplete)
    )
      throw new Error('Invalid actor dispatch transition');
  } else if (actor.progress.state !== 'dispatched' || actor.progress.callId !== callId) {
    throw new Error('Invalid actor settlement transition');
  }
  let progress: OpenTurn['actors'][number]['progress'];
  if (state === 'dispatched') progress = { state, callId };
  else if (state === 'succeeded') {
    if (result === undefined || costComplete === undefined) throw new Error('Missing result');
    progress = { state, callId, result, costComplete };
  } else {
    if (error === undefined) throw new Error('Missing error');
    progress = { state, callId, error };
  }
  return actors.map((a, i) => (i === index ? { ...a, progress } : a));
}

function loadCheckpoint(db: Database.Database, rootId: string, childId: string): ChildCheckpoint {
  const row = db
    .prepare(
      'SELECT child_revision, checkpoint_bytes, checkpoint_sha256 FROM strict_v2_checkpoints WHERE root_id = ? AND child_id = ? LIMIT 1',
    )
    .get(rootId, childId) as
    { child_revision: number; checkpoint_bytes: Buffer; checkpoint_sha256: string } | undefined;
  if (!row) throw new Error('Checkpoint missing in strict_v2_checkpoints');
  const cp = decodeCanonicalBlob(row.checkpoint_bytes, row.checkpoint_sha256) as ChildCheckpoint;
  if (
    !cp ||
    cp.childId !== childId ||
    !Number.isSafeInteger(row.child_revision) ||
    row.child_revision < 0 ||
    row.child_revision >= Number.MAX_SAFE_INTEGER ||
    cp.revision !== row.child_revision
  )
    throw new Error('Invalid checkpoint identity');
  return cp;
}

export function append(
  opts: AdapterOpts,
  owner: StrictWorkerIdentity,
  kind: string,
  rootId: string,
  childId: string,
  args: unknown,
  cp: ChildCheckpoint,
  next: ChildCheckpoint,
): string {
  const { db, generation, processIdentity, handshakeNonceId } = opts;
  const event = {
    rootId,
    generation,
    workerPid: owner.pid,
    processIdentity,
    handshakeNonceId,
    // One operation may consume a given durable child revision, regardless of
    // kind, caller payload or generation. A stale retry is rejected before append.
    operationId: `worker-v2:${canonicalJsonSha256([rootId, childId, cp.revision])}`,
    kind,
    arguments: args,
    child: { id: childId, expectedRevision: cp.revision, checkpoint: next },
    createdAt: new Date().toISOString(),
  };
  assertStrictV2Transaction(db);
  // The journal's replay only proves that this event was persisted. This bridge
  // cannot reconstruct or verify complete publications, and in particular must
  // never turn a replayed dispatch into permission to call the provider again.
  if (appendStrictV2Event(db, event, null).replayed)
    throw new Error('Strict v2 worker replay cannot authorize execution');
  return event.operationId;
}

export function loadForWrite(
  opts: AdapterOpts,
  owner: StrictWorkerIdentity,
  write: Write,
): ChildCheckpoint {
  const { db, processIdentity, handshakeNonceId } = opts;
  assertStrictV2Transaction(db);
  if (
    owner.pid !== process.pid ||
    owner.processIdentity !== processIdentity ||
    owner.handshakeId !== handshakeNonceId
  )
    throw new Error('Lease verification failed: worker context mismatch');
  verifyWorkerLease(opts, owner, write.lease);
  const cp = loadCheckpoint(db, write.lease.rootId, write.childId);
  if (cp.revision !== write.expectedRevision) throw new Error('Checkpoint revision conflict');
  return cp;
}

// Worker-facing success must mean the outermost transaction has committed.
export function atomic<T>(db: Database.Database, operation: () => T): T {
  return strictV2Write(db, operation);
}

export function verifyWorkerLease(
  opts: AdapterOpts,
  owner: StrictWorkerIdentity,
  lease: { rootId: string; epoch: number },
): void {
  const { db, generation } = opts;
  if (owner.handshakeId !== opts.handshakeNonceId)
    throw new Error('Lease verification failed: handshake nonce mismatch');
  if (owner.processIdentity !== opts.processIdentity)
    throw new Error('Lease verification failed: process identity mismatch');
  const active = db
    .prepare('SELECT active_generation FROM strict_v2_roots WHERE root_id = ?')
    .get(lease.rootId) as { active_generation: number } | undefined;
  if (!active || active.active_generation !== generation || lease.epoch !== generation)
    throw new Error('Lease verification failed: inactive generation');
  const row = db
    .prepare(
      `SELECT worker_pid, handshake_nonce_id, process_identity, state
       FROM strict_v2_attempts
       WHERE root_id = ? AND generation = ?
       LIMIT 1`,
    )
    .get(lease.rootId, lease.epoch) as
    | {
        worker_pid: unknown;
        handshake_nonce_id: unknown;
        process_identity: unknown;
        state: unknown;
      }
    | undefined;
  if (!row || typeof row.worker_pid !== 'number' || typeof row.state !== 'string')
    throw new Error('Lease verification failed: no active attempt for root');
  if (row.state !== 'active') throw new Error(`Lease verification failed: attempt is ${row.state}`);
  if (owner.pid !== process.pid) throw new Error('Lease verification failed: PID mismatch');
  if (row.worker_pid !== owner.pid) throw new Error('Lease verification failed: PID mismatch');
  if (row.handshake_nonce_id !== owner.handshakeId)
    throw new Error('Lease verification failed: handshake nonce mismatch');
  if (row.process_identity !== owner.processIdentity)
    throw new Error('Lease verification failed: process identity mismatch');
  verifyRootReservation(db, lease.rootId, owner.pid);
}

function verifyRootReservation(db: Database.Database, rootId: string, ownerPid: number): void {
  const reservation = db
    .prepare(
      `SELECT run.status, run.parent_run_id, run.owner_pid, run.cost_cap_usd, root.full_cap
       FROM main.runs run JOIN main.strict_v2_roots root ON root.root_id = run.id
       WHERE run.id = ?`,
    )
    .get(rootId) as
    | {
        status: unknown;
        parent_run_id: unknown;
        owner_pid: unknown;
        cost_cap_usd: unknown;
        full_cap: unknown;
      }
    | undefined;
  if (
    !reservation ||
    reservation.status !== 'running' ||
    reservation.parent_run_id !== null ||
    reservation.owner_pid !== ownerPid ||
    typeof reservation.full_cap !== 'number' ||
    !Number.isFinite(reservation.full_cap) ||
    reservation.full_cap <= 0 ||
    reservation.cost_cap_usd !== reservation.full_cap
  )
    throw new Error('Lease verification failed: root reservation mismatch');
}
