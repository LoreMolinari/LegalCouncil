import type Database from 'better-sqlite3';
import { checkStrictV2ConfiguredResume } from './strict-v2-configured-resume-admission.js';
import { checkStrictV2ConfiguredResumeSettings } from './strict-v2-configured-resume-settings.js';
import { acquireStrictV2PrespawnHandoff } from './strict-v2-prespawn-handoff.js';
import { bindStrictPreparedHttpTransportForGeneration } from './strict-http-transport.js';
import { environmentKey } from './credentials.js';
import {
  runExperimentalGenerationPricedOwnedConfiguredLifecycle,
  runStrictV2OwnedConfiguredLifecycle,
} from './strict-v2-owned-configured-lifecycle.js';
import { createExperimentalGenerationPricedWorkerReadStore } from './strict-v2-experimental-worker-pricing.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing.js';
import { acknowledgeStrictV2PrespawnBinding } from './strict-v2-prespawn-acknowledgement.js';
import { receiveStrictV2PrespawnCapability } from './strict-v2-prespawn-ipc.js';
import { waitStrictV2PrespawnStart } from './strict-v2-prespawn-start.js';

type Bound = Readonly<{ tokensPerByte: number; framingTokens: number }>;

function validateInput(binding: Readonly<{ rootId: string; generation: number }>, bound: Bound) {
  if (
    !Number.isSafeInteger(binding.generation) ||
    binding.generation < 2 ||
    !bound ||
    !Number.isSafeInteger(bound.tokensPerByte) ||
    bound.tokensPerByte < 1 ||
    !Number.isSafeInteger(bound.framingTokens) ||
    bound.framingTokens < 0
  )
    throw new Error('Invalid configured resume binding');
}

type Handoff = Awaited<ReturnType<typeof acquireStrictV2PrespawnHandoff>>;
type Binding = Readonly<{ rootId: string; generation: number }>;

async function verifyPricedChild(
  db: Database.Database,
  expected: Binding,
  credentialScope: string,
  handoff: Handoff,
): Promise<void> {
  const compatibility = {
    engineRevision: 'strict-worker-v1' as const,
    pricingVersion: 'token-v1' as const,
    credentialScope,
  };
  handoff.assertHeld();
  const history = adaptExperimentalPersistedGenerationPricing(db, expected.rootId, compatibility);
  const attempt = history.state.attempts.at(-1);
  const provider = history.state.snapshot.run.provider.provider;
  if (
    history.state.status !== 'running' ||
    attempt?.generation !== expected.generation ||
    attempt.state !== 'active' ||
    history.records.filter((record) => record.generation === expected.generation).length !== 1 ||
    !createExperimentalGenerationPricedWorkerReadStore(db, compatibility).load(expected.rootId)
  )
    throw new Error('Strict v2 priced configured resume history incompatible');
  checkStrictV2ConfiguredResumeSettings(db, history.state.snapshot);
  const transport = bindStrictPreparedHttpTransportForGeneration(
    db,
    expected.rootId,
    expected.generation,
    credentialScope,
    environmentKey(provider),
  );
  await transport.close();
  handoff.assertHeld();
}

function boundReservation(
  db: Database.Database,
  expected: Binding,
  credentialScope: string,
  handoff: Handoff,
  priced: boolean,
) {
  let checked = false;
  return () => {
    if (checked) throw new Error('Strict v2 bound validation already attempted');
    checked = true;
    handoff.assertHeld();
    if (!priced)
      checkStrictV2ConfiguredResume(
        db,
        expected.rootId,
        expected.generation,
        { engineRevision: 'strict-worker-v1', pricingVersion: 'token-v1', credentialScope },
        'bound',
      );
    handoff.assertHeld();
  };
}

export async function runStrictV2PrespawnConfiguredResumeChild(
  db: Database.Database,
  binding: Readonly<{ rootId: string; generation: number }>,
  credentialScope: string,
  inputBound: Bound,
  signal: AbortSignal,
  timeoutMs = 5000,
) {
  return runConfiguredPrespawnChild(
    db,
    binding,
    credentialScope,
    inputBound,
    signal,
    timeoutMs,
    false,
  );
}

/** Internal opt-in for an already admitted priced generation; never settles the root. */
export async function runExperimentalGenerationPricedPrespawnConfiguredResumeChild(
  db: Database.Database,
  binding: Readonly<{ rootId: string; generation: number }>,
  credentialScope: string,
  inputBound: Bound,
  signal: AbortSignal,
  timeoutMs = 5000,
) {
  return runConfiguredPrespawnChild(
    db,
    binding,
    credentialScope,
    inputBound,
    signal,
    timeoutMs,
    true,
  );
}

async function runConfiguredPrespawnChild(
  db: Database.Database,
  binding: Readonly<{ rootId: string; generation: number }>,
  credentialScope: string,
  inputBound: Bound,
  signal: AbortSignal,
  timeoutMs: number,
  priced: boolean,
) {
  const expected = { rootId: binding.rootId, generation: binding.generation };
  validateInput(expected, inputBound);
  const handoff = await acquireStrictV2PrespawnHandoff(db, expected, timeoutMs);
  const capability = await receiveStrictV2PrespawnCapability(expected, timeoutMs);
  const { handshakeNonceId } = handoff.bindPrespawn(capability);
  const { pid, processIdentity } = handoff.evidence;
  const owner = Object.freeze({ pid, processIdentity, handshakeId: handshakeNonceId });
  const gate = waitStrictV2PrespawnStart(handoff.evidence, handoff.assertHeld, timeoutMs);
  const gatedHandoff = {
    ...handoff,
    assertHeld: gate.assertValid,
    releaseAfterDrain() {
      gate.assertValid();
      handoff.releaseAfterDrain();
    },
  };
  try {
    const lifecycle = priced
      ? runExperimentalGenerationPricedOwnedConfiguredLifecycle
      : runStrictV2OwnedConfiguredLifecycle;
    return await lifecycle(
      db,
      {
        ...expected,
        owner,
        handoff: gatedHandoff,
        reserve: boundReservation(db, expected, credentialScope, handoff, priced),
      },
      credentialScope,
      { ...inputBound },
      signal,
      async () => {
        if (priced) await verifyPricedChild(db, expected, credentialScope, handoff);
        await acknowledgeStrictV2PrespawnBinding(handoff.evidence, handoff.assertHeld);
        await gate.ready;
        gate.assertValid();
        if (priced) await verifyPricedChild(db, expected, credentialScope, handoff);
      },
      gate.stopRequested,
      handoff.assertHeld,
    );
  } finally {
    gate.close();
  }
}
