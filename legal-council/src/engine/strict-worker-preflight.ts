import type { ChildCheckpoint, Lease, LoadedRun, RunSnapshot } from '../types/run-store.js';
import type {
  StrictWorkerIdentity,
  StrictWorkerOptions,
  StrictWorkerResult,
} from './strict-worker-contract.js';
import { check, CleanCheckpointInterruption, Failure } from './strict-worker-state.js';
import { UndrainedTransport } from './strict-worker-contract.js';
import { isPidDraining } from './strict-worker-transport.js';

export function workerFailure(
  error: unknown,
  outstanding: boolean,
  confirmInterruption: () => void,
): { result: StrictWorkerResult; retainGuard: boolean } {
  if (error instanceof UndrainedTransport)
    return {
      result: {
        status: 'undrained',
        reason: error.message || 'Local transport cleanup unconfirmed',
      },
      retainGuard: true,
    };
  if (outstanding)
    return {
      result: { status: 'uncertain', reason: 'Actor outcome uncertain' },
      retainGuard: false,
    };
  if (error instanceof CleanCheckpointInterruption) {
    try {
      confirmInterruption();
      return { result: { status: 'interrupted', reason: error.message }, retainGuard: false };
    } catch {
      return {
        result: { status: 'undrained', reason: 'Durable drain confirmation unavailable' },
        retainGuard: true,
      };
    }
  }
  return {
    result:
      error instanceof Failure
        ? { status: error.kind, reason: error.message }
        : { status: 'error', reason: 'Strict worker failed' },
    retainGuard: false,
  };
}

export function checkDispatchAllowed(options: StrictWorkerOptions, lease: Lease): void {
  if (options.trusted.handshake) {
    const isActive = options.trusted.handshake.isActive(lease.rootId, lease.epoch);
    if (isActive === false || isActive === null) {
      throw new Failure('uncertain', 'Handshake revoked before dispatch');
    }
  }
  if (isPidDraining()) throw new UndrainedTransport();
}

export function signalWorkerDrain(
  options: StrictWorkerOptions,
  owner: StrictWorkerIdentity,
  lease: Lease,
): void {
  if (options.trusted.handshake) {
    try {
      options.trusted.handshake.signalDrain(owner.pid, lease.rootId, lease.epoch);
    } catch {
      throw new UndrainedTransport('Durable drain confirmation unavailable');
    }
  }
}

export function workerStatus(
  children: ChildCheckpoint[],
): 'stopped' | 'stopped_at_cap' | 'completed' {
  return children.some((c) => c.terminal?.status === 'stopped')
    ? 'stopped'
    : children.some((c) => c.terminal?.status === 'stopped_at_cap')
      ? 'stopped_at_cap'
      : 'completed';
}

/** Complete the optional process handshake before loading or binding transport. */
export function handshakeWorker(
  options: StrictWorkerOptions,
  owner: StrictWorkerIdentity,
  lease: Lease,
): StrictWorkerIdentity {
  const handshake = options.trusted.handshake;
  if (!handshake) return owner;
  const proof = owner.processProof;
  const verified = handshake.verifyProcessIdentity(
    proof ? proof.pid : owner.pid,
    proof ? proof.processToken : owner.processIdentity,
    lease.rootId,
    lease.epoch,
  );
  if (!verified.handshake)
    throw new Failure('error', `Handshake verification failed: ${verified.reason}`);
  const completed = handshake.completeHandshake(
    owner.pid,
    lease.rootId,
    lease.epoch,
    verified.nonceId ?? '',
  );
  if (!completed.handshake)
    throw new Failure('error', `Handshake completion failed: ${completed.reason}`);
  return completed.nonceId ? Object.freeze({ ...owner, handshakeId: completed.nonceId }) : owner;
}

/** Check the store view before invoking the trusted semantic validator. */
export function checkWorkerView(view: LoadedRun, lease: Lease, revision: string): void {
  const snapshot = view.snapshot;
  check(
    snapshot.version === 1 &&
      snapshot.engineRevision === revision &&
      snapshot.root.id === lease.rootId,
    'Incompatible snapshot',
  );
  check(
    Number.isFinite(view.recordedSpendUsd) &&
      view.recordedSpendUsd >= 0 &&
      Number.isFinite(snapshot.root.cost_cap_usd) &&
      snapshot.root.cost_cap_usd >= 0,
    'Invalid cost',
  );
  check(
    snapshot.children.length === view.children.length &&
      new Set(snapshot.children.map((c) => c.id)).size === snapshot.children.length &&
      new Set(view.children.map((c) => c.childId)).size === view.children.length &&
      snapshot.children.every((c) => view.children.some((cp) => cp.childId === c.id)),
    'Invalid children',
  );
}

export function bindWorkerTransport(
  options: StrictWorkerOptions,
  snapshot: RunSnapshot,
): ReturnType<StrictWorkerOptions['trusted']['bind']> {
  let transport: ReturnType<StrictWorkerOptions['trusted']['bind']>;
  try {
    transport = options.trusted.bind(snapshot);
  } catch {
    throw new Failure('error', 'Credential scope or transport binding failed');
  }
  check(transport && typeof transport.drain === 'function', 'Invalid bound transport');
  if (options.boundedDispatch)
    check(
      'prepare' in transport &&
        typeof transport.prepare === 'function' &&
        'callPrepared' in transport &&
        typeof transport.callPrepared === 'function',
      'Prepared transport required',
    );
  else
    check(
      'callOnce' in transport && typeof transport.callOnce === 'function',
      'Invalid bound transport',
    );
  return transport;
}
