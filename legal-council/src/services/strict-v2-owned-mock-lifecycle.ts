import type Database from 'better-sqlite3';
import { adaptVerifiedStrictV2History } from '../db/strict-v2-adapter-validated.js';
import { publishStrictV2Drain } from '../db/strict-v2-drain.js';
import {
  bindStrictMockTransport,
  strictMockTestControls,
} from '../engine/strict-mock-transport.js';
import { validateStrictV2ActiveHistory } from '../engine/strict-validator-v2.js';
import type {
  StrictBoundTransport,
  StrictWorkerOptions,
} from '../engine/strict-worker-contract.js';
import { runStrictWorker } from '../engine/strict-worker.js';
import {
  adaptVerifiedStrictV2GenerationHistory,
  createStrictV2WorkerStore,
} from './strict-v2-experimental.js';
import type { prepareStrictV2OwnedMockBootstrap } from './strict-v2-owned-mock-bootstrap.js';

type Child = Awaited<ReturnType<typeof prepareStrictV2OwnedMockBootstrap>> & {
  generation?: number;
};

function mockLifecycle(verify: () => void, signal: AbortSignal, testControls: boolean) {
  let transport: StrictBoundTransport | undefined;
  let pending: Promise<unknown> | undefined;
  let cleanup: Promise<void> | undefined;
  let state: 'open' | 'closing' | 'closed' | 'uncertain' = 'open';
  const bind: StrictWorkerOptions['trusted']['bind'] = (snapshot) => {
    if (transport || state !== 'open') throw new Error('Strict v2 transport already bound');
    const controls = testControls ? { ...strictMockTestControls(process.env), signal } : undefined;
    const owned = bindStrictMockTransport(snapshot, controls);
    transport = owned;
    return {
      callOnce(params) {
        if (state !== 'open' || pending || cleanup)
          return Promise.reject(new Error('Strict v2 transport unavailable'));
        const call = new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
          verify();
          if (signal.aborted) throw new Error('Strict v2 dispatch stopped before send');
          return owned.callOnce(params);
        });
        pending = call;
        void call.then(
          () => {
            if (pending === call) pending = undefined;
          },
          () => {
            if (pending === call) pending = undefined;
          },
        );
        return call;
      },
      drain() {
        if (cleanup) return cleanup;
        const drain = Promise.resolve().then(() => owned.drain());
        cleanup = drain;
        void drain.then(
          () => {
            if (cleanup === drain) cleanup = undefined;
          },
          () => {
            state = 'uncertain';
            if (cleanup === drain) cleanup = undefined;
          },
        );
        return drain;
      },
    };
  };
  return {
    bind,
    close: async (): Promise<boolean> =>
      closeMockTransport(
        transport,
        () => state === 'open' && !pending && !cleanup,
        (next) => {
          state = next;
        },
      ),
  };
}

async function closeMockTransport(
  transport: StrictBoundTransport | undefined,
  available: () => boolean,
  setState: (state: 'closing' | 'closed' | 'uncertain') => void,
): Promise<boolean> {
  if (!available()) return false;
  setState('closing');
  try {
    if (transport) await transport.drain();
    setState('closed');
    return true;
  } catch {
    setState('uncertain');
    return false;
  }
}

function mockInterruption(
  checkpoint: Parameters<NonNullable<StrictWorkerOptions['interruptAfterCheckpoint']>>[0],
) {
  const turn = strictMockTestControls(process.env).interruptAfterTurn;
  return turn !== undefined && checkpoint.machine.turnsTaken >= turn;
}

function workerOptions(
  db: Database.Database,
  child: Child,
  signal: AbortSignal,
  testControls: boolean,
  stopRequested?: () => boolean,
) {
  const { rootId, owner, handoff } = child;
  const lease = { rootId, epoch: child.generation ?? 1 };
  const binding = {
    engineRevision: 'strict-worker-v1' as const,
    pricingVersion: 'token-v1' as const,
    credentialScope: '',
  };
  const { store, writes } = createStrictV2WorkerStore(
    {
      db,
      generation: lease.epoch,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
    },
    binding,
    owner,
  );
  const lifecycle = mockLifecycle(
    () => {
      handoff.assertHeld();
      writes.verifyLease(owner, lease);
    },
    signal,
    testControls,
  );
  const options: StrictWorkerOptions = {
    owner,
    lease,
    store,
    writes,
    signal,
    stopRequested,
    executionScope: handoff.databaseIdentity,
    interruptAfterCheckpoint: testControls ? mockInterruption : undefined,
    trusted: {
      bind: lifecycle.bind,
      validate: () => {
        handoff.assertHeld();
        if (lease.epoch === 1) {
          if (!validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, rootId), binding).ok)
            throw new Error('Strict v2 mock history invalid');
        } else {
          adaptVerifiedStrictV2GenerationHistory(db, rootId, binding);
        }
        return true;
      },
    },
  };
  return { options, lifecycle };
}

/** Run the offline worker while retaining its original IPC-backed claim through local drain. */
export async function runStrictV2OwnedMockLifecycle(
  db: Database.Database,
  child: Child,
  signal: AbortSignal,
  onReserved: () => Promise<void> = async () => {},
  testControls = false,
  stopRequested?: () => boolean,
) {
  child.reserve();
  try {
    await onReserved();
    child.handoff.assertHeld();
    const { options, lifecycle } = workerOptions(db, child, signal, testControls, stopRequested);
    child.handoff.assertHeld();
    const result = await runStrictWorker(options);
    if (!['completed', 'stopped', 'stopped_at_cap', 'interrupted'].includes(result.status))
      return result;
    if (!(await lifecycle.close()))
      return { status: 'undrained' as const, reason: 'Transport lifecycle uncertain' };
    child.handoff.assertHeld();
    publishStrictV2Drain(
      db,
      {
        rootId: child.rootId,
        generation: child.generation ?? 1,
        workerPid: child.owner.pid,
        processIdentity: child.owner.processIdentity,
        handshakeNonceId: child.owner.handshakeId,
        transportDrained: true,
      },
      child.handoff.assertHeld,
    );
    child.handoff.releaseAfterDrain();
    return result;
  } catch {
    return { status: 'undrained' as const, reason: 'Worker lifecycle outcome unavailable' };
  }
}
