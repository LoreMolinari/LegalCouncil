import type Database from 'better-sqlite3';
import { verifyStrictV2PrespawnObservedBinding } from '../db/strict-v2-prespawn-observed-binding.js';
import {
  settleStrictV2ConfiguredDirect,
  settleStrictV2ConfiguredProxy,
  settleStrictV2OfflineMock,
} from '../db/strict-v2-root-settlement.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';
import { environmentKey, providerWorkerEnvironment } from './credentials.js';
import { validateStrictProviderCredentialScope } from './strict-provider-credential-scope.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-experimental.js';
import type { startStrictV2Child } from './strict-v2-startup-protocol.js';

type Evidence = Awaited<ReturnType<typeof startStrictV2Child>>;
type Bound = Readonly<{ tokensPerByte: number; framingTokens: number }>;
export type ConfiguredOutcome =
  | { status: 'reservation_retained' }
  | {
      status: 'settled';
      workerStatus: 'completed' | 'stopped' | 'stopped_at_cap' | 'errored';
      spendUsd: number;
    };

export async function finishStrictV2PrespawnConfigured(
  control: { ready: Promise<Evidence>; exited: Promise<unknown> },
  stop: () => void,
  takeEligibility: () => boolean,
  settle: (evidence: Evidence) => ConfiguredOutcome,
): Promise<ConfiguredOutcome> {
  try {
    const evidence = await control.ready;
    const exit = await control.exited;
    if (
      !exit ||
      typeof exit !== 'object' ||
      !('code' in exit) ||
      exit.code !== 0 ||
      !('signal' in exit) ||
      exit.signal !== null ||
      takeEligibility() !== true
    )
      return { status: 'reservation_retained' };
    return settle(evidence);
  } catch {
    stop();
    await control.exited;
    return { status: 'reservation_retained' };
  }
}

function observedLease(db: Database.Database, evidence: Evidence) {
  return {
    rootId: evidence.rootId,
    generation: evidence.generation,
    workerPid: evidence.pid,
    processIdentity: evidence.processIdentity,
    handshakeNonceId: verifyStrictV2PrespawnObservedBinding(db, evidence),
  };
}

export function settleStrictV2PrespawnOffline(db: Database.Database, evidence: Evidence) {
  return settleStrictV2OfflineMock(db, observedLease(db, evidence), {
    replay: replayStrictV2Generations,
    verify: verifyStrictV2GenerationHistory,
  });
}

export function checkStrictV2PrespawnConfiguredInput(
  db: Database.Database,
  binding: { rootId: string; generation: number },
  credentialScope: string,
  inputBound: Bound,
): { provider: string; environment: NodeJS.ProcessEnv } {
  if (
    !inputBound ||
    !Number.isSafeInteger(inputBound.tokensPerByte) ||
    inputBound.tokensPerByte < 1 ||
    !Number.isSafeInteger(inputBound.framingTokens) ||
    inputBound.framingTokens < 0
  )
    throw new Error('Invalid configured resume input bound');
  const history = adaptVerifiedStrictV2GenerationHistory(db, binding.rootId, {
    engineRevision: 'strict-worker-v1',
    pricingVersion: 'token-v1',
    credentialScope,
  });
  const provider = history.state.snapshot.run.provider;
  const key = environmentKey(provider.provider);
  if (
    !validateStrictProviderCredentialScope(credentialScope, {
      provider: provider.provider,
      baseUrl: provider.baseUrl,
      apiKey: key,
    })
  )
    throw new Error('Configured resume credential changed');
  return {
    provider: provider.provider,
    environment: providerWorkerEnvironment(provider.provider),
  };
}

export function settleStrictV2PrespawnConfigured(
  db: Database.Database,
  evidence: Evidence,
  credentialScope: string,
  provider: string,
): ConfiguredOutcome {
  const settle =
    provider === 'litellm' ? settleStrictV2ConfiguredProxy : settleStrictV2ConfiguredDirect;
  const result = settle(
    db,
    observedLease(db, evidence),
    { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
    credentialScope,
  );
  return { status: 'settled', workerStatus: result.status, spendUsd: result.spendUsd };
}
