import type Database from 'better-sqlite3';
import { publishStrictV2Drain } from '../db/strict-v2-drain.js';
import {
  claimStrictV2Execution,
  strictV2ExecutionGuardKey,
} from '../db/strict-v2-execution-claim.js';
import type {
  StrictBoundTransport,
  StrictWorkerOptions,
} from '../engine/strict-worker-contract.js';
import { bindStrictMockTransport } from '../engine/strict-mock-transport.js';
import { runStrictWorker } from '../engine/strict-worker.js';
import { bindStrictHttpTransport } from './strict-http-transport.js';

const rootsKey = Symbol.for('legal-council.strict-v2.lifecycle-roots.v1');
const shared = globalThis as typeof globalThis & { [rootsKey]?: Set<string> };
const activeRoots = (shared[rootsKey] ??= new Set<string>());

type LifecycleOptions = Omit<StrictWorkerOptions, 'trusted'> & {
  trusted: Omit<StrictWorkerOptions['trusted'], 'bind'>;
};

/**
 * Hold the lifecycle claim across a synchronous reservation and its worker.
 * A failed reservation retains the claim because commit status may be unknown.
 * Only a lifecycle that proves a clean drain releases it.
 */
export async function runStrictV2ClaimedLifecycle<T>(
  db: Database.Database,
  rootId: string,
  reserve: () => T,
  prepareWorker: (reservation: T) => LifecycleOptions,
): Promise<Awaited<ReturnType<typeof runStrictWorker>>> {
  const key = strictV2ExecutionGuardKey(db, rootId);
  if (activeRoots.has(key)) throw new Error('Worker already active');
  activeRoots.add(key);
  let claim: ReturnType<typeof claimStrictV2Execution>;
  try {
    claim = claimStrictV2Execution(db, rootId);
    if (key !== JSON.stringify([claim.databaseIdentity, rootId])) {
      claim.release();
      throw new Error('Worker execution claim unavailable');
    }
  } catch (error) {
    activeRoots.delete(key);
    throw error;
  }
  claim.assertHeld();
  const reservation = reserve();
  try {
    const options = prepareWorker(reservation);
    if (options.lease.rootId !== rootId || options.trusted.handshake)
      return { status: 'undrained', reason: 'Worker lifecycle boundary invalid' };
    return await runClaimedWorker(db, options, key, claim);
  } catch {
    return { status: 'undrained', reason: 'Worker lifecycle outcome unavailable' };
  }
}

/**
 * Experimental lifecycle boundary. It constructs its own transport and never exposes
 * it to the caller. A separate SQLite write lock excludes cooperating lifecycle workers
 * for this database and root, and each send rechecks both the claim and persisted lease.
 * This does not authorize root settlement or production launch.
 */
export async function runStrictV2WithLifecycleDrain(
  db: Database.Database,
  options: LifecycleOptions,
  apiKey?: string,
): Promise<Awaited<ReturnType<typeof runStrictWorker>>> {
  if (options.trusted.handshake)
    throw new Error('Strict v2 lifecycle drain requires its own handshake boundary');
  const lease = structuredClone(options.lease);
  const owner = structuredClone(options.owner);
  const rootId = lease.rootId;
  let key: string;
  try {
    key = strictV2ExecutionGuardKey(db, rootId);
  } catch {
    return { status: 'error', reason: 'Worker execution claim unavailable' };
  }
  if (activeRoots.has(key)) return { status: 'error', reason: 'Worker already active' };
  activeRoots.add(key);
  let claim: ReturnType<typeof claimStrictV2Execution>;
  try {
    claim = claimStrictV2Execution(db, rootId);
  } catch {
    activeRoots.delete(key);
    return { status: 'error', reason: 'Worker execution claim unavailable' };
  }
  try {
    if (key !== JSON.stringify([claim.databaseIdentity, rootId])) {
      claim.release();
      activeRoots.delete(key);
      return { status: 'error', reason: 'Worker execution claim unavailable' };
    }
    return await runClaimedWorker(db, { ...options, lease, owner }, key, claim, apiKey);
  } catch {
    return { status: 'undrained', reason: 'Worker lifecycle outcome unavailable' };
  }
}

async function runClaimedWorker(
  db: Database.Database,
  options: LifecycleOptions,
  key: string,
  claim: ReturnType<typeof claimStrictV2Execution>,
  apiKey?: string,
): Promise<Awaited<ReturnType<typeof runStrictWorker>>> {
  const lease = structuredClone(options.lease);
  const owner = structuredClone(options.owner);
  claim.assertHeld();
  if (strictV2ExecutionGuardKey(db, lease.rootId) !== key)
    return { status: 'undrained', reason: 'Worker execution claim unavailable' };
  const result = await runOwnedWorker(
    db,
    { ...options, lease, owner, executionScope: claim.databaseIdentity },
    claim.assertHeld,
    apiKey,
  );
  if (
    result.status === 'completed' ||
    result.status === 'stopped' ||
    result.status === 'stopped_at_cap' ||
    result.status === 'interrupted'
  ) {
    try {
      claim.release();
      activeRoots.delete(key);
    } catch {
      return { status: 'undrained', reason: 'Worker execution claim release unavailable' };
    }
  }
  return result;
}

async function runOwnedWorker(
  db: Database.Database,
  options: LifecycleOptions,
  assertClaim: () => void,
  apiKey?: string,
): Promise<Awaited<ReturnType<typeof runStrictWorker>>> {
  const lifecycle = createTransportLifecycle(
    () => {
      assertClaim();
      options.writes.verifyLease(options.owner, options.lease);
    },
    options.signal,
    apiKey,
  );
  const trusted = { validate: options.trusted.validate, bind: lifecycle.bind };
  const result = await runStrictWorker({ ...options, trusted });
  if (
    result.status !== 'completed' &&
    result.status !== 'stopped' &&
    result.status !== 'stopped_at_cap' &&
    result.status !== 'interrupted'
  )
    return result;
  if (!(await lifecycle.close()))
    return { status: 'undrained', reason: 'Transport lifecycle uncertain' };
  try {
    publishStrictV2Drain(
      db,
      {
        rootId: options.lease.rootId,
        generation: options.lease.epoch,
        workerPid: options.owner.pid,
        processIdentity: options.owner.processIdentity,
        handshakeNonceId: options.owner.handshakeId,
        transportDrained: true,
      },
      assertClaim,
    );
  } catch {
    return { status: 'undrained', reason: 'Transport drain publication unavailable' };
  }
  return result;
}

interface TransportLifecycleState {
  state: 'open' | 'closing' | 'closed' | 'uncertain';
  pending?: Promise<unknown>;
  cleanup?: Promise<void>;
}

function wrapTransport(
  owned: StrictBoundTransport,
  lifecycle: TransportLifecycleState,
  verifyLease: () => void,
  signal?: AbortSignal,
): StrictBoundTransport {
  return {
    callOnce(params) {
      if (lifecycle.state !== 'open' || lifecycle.pending || lifecycle.cleanup)
        return Promise.reject(new Error('Strict v2 transport unavailable'));
      const call = Promise.resolve().then(() => {
        verifyLease();
        if (signal?.aborted) throw new Error('Strict v2 dispatch stopped before send');
        return owned.callOnce(params);
      });
      lifecycle.pending = call;
      void call.then(
        () => {
          if (lifecycle.pending === call) lifecycle.pending = undefined;
        },
        () => {
          if (lifecycle.pending === call) lifecycle.pending = undefined;
        },
      );
      return call;
    },
    drain() {
      if (lifecycle.cleanup) return lifecycle.cleanup;
      const drain = Promise.resolve().then(() => owned.drain());
      lifecycle.cleanup = drain;
      void drain.then(
        () => {
          if (lifecycle.cleanup === drain) lifecycle.cleanup = undefined;
        },
        () => {
          lifecycle.state = 'uncertain';
          if (lifecycle.cleanup === drain) lifecycle.cleanup = undefined;
        },
      );
      return drain;
    },
  };
}

function createTransportLifecycle(verifyLease: () => void, signal?: AbortSignal, apiKey?: string) {
  const lifecycle: TransportLifecycleState = { state: 'open' };
  let transport: StrictBoundTransport | undefined;
  let closeTransport: (() => Promise<void>) | undefined;
  return {
    bind: (
      snapshot: Parameters<StrictWorkerOptions['trusted']['bind']>[0],
    ): StrictBoundTransport => {
      if (transport || lifecycle.state !== 'open')
        throw new Error('Strict v2 transport already bound');
      if (snapshot.provider.provider === 'mock') {
        if (apiKey !== undefined) throw new Error('Unexpected mock credential');
        const mockTransport = bindStrictMockTransport(snapshot);
        transport = mockTransport;
        closeTransport = () => mockTransport.drain();
      } else {
        const httpTransport = bindStrictHttpTransport(snapshot, apiKey);
        transport = httpTransport;
        closeTransport = () => httpTransport.close();
      }
      return wrapTransport(transport, lifecycle, verifyLease, signal);
    },
    async close(): Promise<boolean> {
      if (lifecycle.state !== 'open' || lifecycle.pending || lifecycle.cleanup) return false;
      lifecycle.state = 'closing';
      try {
        if (closeTransport) await closeTransport();
        lifecycle.state = 'closed';
        return true;
      } catch {
        lifecycle.state = 'uncertain';
        return false;
      }
    },
  };
}
