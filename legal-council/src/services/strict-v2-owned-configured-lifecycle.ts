import type Database from 'better-sqlite3';
import { adaptVerifiedStrictV2History } from '../db/strict-v2-adapter-validated.js';
import { publishStrictV2Drain } from '../db/strict-v2-drain.js';
import { verifyStrictV2PrespawnObservedBinding } from '../db/strict-v2-prespawn-observed-binding.js';
import { validateStrictV2ActiveHistory } from '../engine/strict-validator-v2.js';
import type {
  StrictPreparedTransport,
  StrictWorkerOptions,
} from '../engine/strict-worker-contract.js';
import { runStrictWorker } from '../engine/strict-worker.js';
import { environmentKey } from './credentials.js';
import {
  bindStrictPreparedHttpTransport,
  bindStrictPreparedHttpTransportForGeneration,
} from './strict-http-transport.js';
import { createExperimentalGenerationPricedWorkerStore } from './strict-v2-experimental-worker-pricing.js';
import {
  adaptVerifiedStrictV2GenerationHistory,
  createStrictV2WorkerStore,
} from './strict-v2-experimental.js';
import type { prepareStrictV2OwnedConfiguredBootstrap } from './strict-v2-owned-configured-bootstrap.js';
import type {
  StrictV2PreparedProxyRequest,
  StrictV2PreparedRequest,
} from './strict-v2-request-bound.js';

type Child = Awaited<ReturnType<typeof prepareStrictV2OwnedConfiguredBootstrap>> & {
  generation?: number;
};
type InputBound = NonNullable<StrictWorkerOptions['boundedDispatch']>;

function wrapPreparedTransport(
  owned: ReturnType<typeof bindStrictPreparedHttpTransport>,
  verify: () => void,
  signal: AbortSignal,
  lifecycle: {
    state: 'open' | 'closing' | 'closed' | 'uncertain';
    pending?: Promise<unknown>;
    cleanup?: Promise<void>;
  },
): StrictPreparedTransport {
  const prepareRequest = owned.prepare;
  return {
    prepare: (params, bound) => prepareRequest(params, bound),
    callPrepared(request) {
      if (lifecycle.state !== 'open' || lifecycle.pending || lifecycle.cleanup)
        return Promise.reject(new Error('Strict v2 transport unavailable'));
      const call = Promise.resolve().then(() => {
        verify();
        if (signal.aborted) throw new Error('Strict v2 dispatch stopped before send');
        return owned.callPrepared(
          request as Readonly<StrictV2PreparedRequest | StrictV2PreparedProxyRequest>,
        );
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

function ownedTransport(
  verify: () => void,
  signal: AbortSignal,
  generationPricing?: {
    db: Database.Database;
    rootId: string;
    generation: number;
    credentialScope: string;
  },
) {
  let transport: ReturnType<typeof bindStrictPreparedHttpTransport> | undefined;
  const lifecycle: Parameters<typeof wrapPreparedTransport>[3] = { state: 'open' };
  const bind: StrictWorkerOptions['trusted']['bind'] = (snapshot): StrictPreparedTransport => {
    if (transport || lifecycle.state !== 'open')
      throw new Error('Strict v2 transport already bound');
    const provider = snapshot.provider.provider;
    if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'litellm')
      throw new Error('Strict v2 configured transport requires a supported provider');
    const owned = generationPricing
      ? bindStrictPreparedHttpTransportForGeneration(
          generationPricing.db,
          generationPricing.rootId,
          generationPricing.generation,
          generationPricing.credentialScope,
          environmentKey(provider),
          signal,
        )
      : bindStrictPreparedHttpTransport(snapshot, environmentKey(provider), signal);
    transport = owned;
    return wrapPreparedTransport(owned, verify, signal, lifecycle);
  };
  return {
    bind,
    async close(): Promise<boolean> {
      if (lifecycle.state !== 'open' || lifecycle.pending || lifecycle.cleanup) return false;
      lifecycle.state = 'closing';
      try {
        if (transport) await transport.close();
        lifecycle.state = 'closed';
        return true;
      } catch {
        lifecycle.state = 'uncertain';
        return false;
      }
    },
  };
}

function validateConfiguredHistory(
  db: Database.Database,
  child: Child,
  binding: {
    engineRevision: 'strict-worker-v1';
    pricingVersion: 'token-v1';
    credentialScope: string;
  },
  store: ReturnType<typeof createStrictV2WorkerStore>['store'],
  generationPricing: boolean,
): true {
  child.handoff.assertHeld();
  if (generationPricing) {
    if (!store.load(child.rootId)) throw new Error('Strict v2 configured history invalid');
  } else if ((child.generation ?? 1) === 1) {
    if (!validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, child.rootId), binding).ok)
      throw new Error('Strict v2 configured history invalid');
  } else {
    adaptVerifiedStrictV2GenerationHistory(db, child.rootId, binding);
  }
  return true;
}

function configuredWorkerOptions(
  db: Database.Database,
  child: Child,
  credentialScope: string,
  inputBound: InputBound,
  signal: AbortSignal,
  stopRequested?: () => boolean,
  generationPricing = false,
) {
  const lease = { rootId: child.rootId, epoch: child.generation ?? 1 };
  const binding = {
    engineRevision: 'strict-worker-v1' as const,
    pricingVersion: 'token-v1' as const,
    credentialScope,
  };
  const createStore = generationPricing
    ? createExperimentalGenerationPricedWorkerStore
    : createStrictV2WorkerStore;
  const { store, writes } = createStore(
    {
      db,
      generation: lease.epoch,
      processIdentity: child.owner.processIdentity,
      handshakeNonceId: child.owner.handshakeId,
      requireDispatchBound: true,
    },
    binding,
    child.owner,
  );
  const lifecycle = ownedTransport(
    () => {
      child.handoff.assertHeld();
      writes.verifyLease(child.owner, lease);
    },
    signal,
    generationPricing
      ? { db, rootId: child.rootId, generation: lease.epoch, credentialScope }
      : undefined,
  );
  const options: StrictWorkerOptions = {
    owner: child.owner,
    lease,
    store,
    writes,
    boundedDispatch: inputBound,
    signal,
    stopRequested,
    executionScope: child.handoff.databaseIdentity,
    trusted: {
      bind: lifecycle.bind,
      validate: () => validateConfiguredHistory(db, child, binding, store, generationPricing),
    },
  };
  return { options, lifecycle };
}

/**
 * Experimental child-owned configured execution. Input-token assumptions are conditional;
 * proxy costs are estimates, not charge bounds, and no root settlement is authorized.
 */
export async function runStrictV2OwnedConfiguredLifecycle(
  db: Database.Database,
  child: Child,
  credentialScope: string,
  inputBound: InputBound,
  signal: AbortSignal,
  onReserved: () => Promise<void> = async () => {},
  stopRequested?: () => boolean,
  assertReservationOwnership: () => void = child.handoff.assertHeld,
) {
  return runOwnedConfiguredLifecycle(
    db,
    child,
    credentialScope,
    inputBound,
    signal,
    onReserved,
    stopRequested,
    false,
    assertReservationOwnership,
  );
}

/**
 * Explicitly opt-in worker for an already admitted priced generation.
 * It does not authorize admission, public resume, or root settlement.
 */
export async function runExperimentalGenerationPricedOwnedConfiguredLifecycle(
  db: Database.Database,
  child: Child,
  credentialScope: string,
  inputBound: InputBound,
  signal: AbortSignal,
  onReserved: () => Promise<void> = async () => {},
  stopRequested?: () => boolean,
  assertReservationOwnership: () => void = child.handoff.assertHeld,
) {
  if (!Number.isSafeInteger(child.generation) || (child.generation ?? 0) < 2)
    throw new Error('Generation pricing lifecycle requires a subsequent generation');
  return runOwnedConfiguredLifecycle(
    db,
    child,
    credentialScope,
    inputBound,
    signal,
    onReserved,
    stopRequested,
    true,
    assertReservationOwnership,
  );
}

function validateConfiguredHandoff(db: Database.Database, child: Child): number {
  const generation = child.generation ?? 1;
  if (
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    child.handoff.evidence.rootId !== child.rootId ||
    child.handoff.evidence.generation !== generation ||
    child.handoff.evidence.pid !== child.owner.pid ||
    child.handoff.evidence.processIdentity !== child.owner.processIdentity
  )
    throw new Error('Strict v2 configured handoff binding invalid');
  if (
    child.handoff.evidence.handshakeId !== child.owner.handshakeId &&
    verifyStrictV2PrespawnObservedBinding(db, child.handoff.evidence) !== child.owner.handshakeId
  )
    throw new Error('Strict v2 configured handoff binding invalid');
  return generation;
}

async function runOwnedConfiguredLifecycle(
  db: Database.Database,
  child: Child,
  credentialScope: string,
  inputBound: InputBound,
  signal: AbortSignal,
  onReserved: () => Promise<void>,
  stopRequested: (() => boolean) | undefined,
  generationPricing: boolean,
  assertReservationOwnership: () => void,
) {
  const generation = validateConfiguredHandoff(db, child);
  assertReservationOwnership();
  child.reserve();
  try {
    await onReserved();
    child.handoff.assertHeld();
    const { options, lifecycle } = configuredWorkerOptions(
      db,
      child,
      credentialScope,
      inputBound,
      signal,
      stopRequested,
      generationPricing,
    );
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
        generation,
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
