import { realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import type { StrictV2StopReason } from '../db/strict-v2-final-settlement.js';
import {
  settleStrictV2ConfiguredDirect,
  settleStrictV2ConfiguredProxy,
} from '../db/strict-v2-root-settlement.js';
import { validateStrictV2Initial } from '../engine/strict-v2-initial-validator.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { ServiceError } from './errors.js';
import { environmentKey, providerWorkerEnvironment } from './credentials.js';
import type { LaunchRegistry } from './launch-registry.js';
import type { prepareStrictV2ConfiguredLaunch } from './strict-v2-configured-preparation.js';
import {
  spawnStrictV2HandshakenExitWorker,
  useStrictV2ExitAuthorization,
} from './strict-v2-exit.js';
import {
  strictV2StartupAcknowledgement,
  strictV2StartupWithAcknowledgement,
} from './strict-v2-startup-protocol.js';
import { validateStrictProviderCredentialScope } from './strict-provider-credential-scope.js';

type PreparedLaunch = Awaited<ReturnType<typeof prepareStrictV2ConfiguredLaunch>>;
type InputBound = Readonly<{ tokensPerByte: number; framingTokens: number }>;
type StartupOutcome =
  { status: 'accepted' } | { status: 'rejected'; code: 'budget_exceeded' } | { status: 'unknown' };
type Outcome =
  | {
      status: 'reservation_retained';
      reason: 'child_failed' | 'startup_failed' | 'stopped' | 'settlement_unconfirmed';
    }
  | {
      status: 'settled';
      workerStatus: 'completed' | 'stopped' | 'stopped_at_cap' | 'errored';
      spendUsd: number;
    };

/**
 * Settlement requires authenticated child exit, durable drain, and full replay.
 * Input bounds and proxy estimates are not guarantees of provider charges.
 */
export function superviseStrictV2ConfiguredLaunch(
  registry: LaunchRegistry,
  db: Database.Database,
  prepared: PreparedLaunch,
  inputBound: InputBound,
): { startup: Promise<StartupOutcome>; done: Promise<Outcome>; stop(): void } {
  const { detached, bound, environment, path } = validateSupervisorInput(db, prepared, inputBound);
  const rootId = detached.snapshot.run.root.id;
  let child: ReturnType<typeof spawnStrictV2HandshakenExitWorker> | undefined;
  let stopped = false;
  let reportStartup!: (outcome: StartupOutcome) => void;
  const startup = new Promise<StartupOutcome>((resolve) => {
    reportStartup = resolve;
  });
  let begin!: () => void;
  const ready = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const done: Promise<Outcome> = ready
    .then(() =>
      runConfiguredWorker({
        db,
        detached,
        bound,
        environment,
        path,
        reportStartup,
        isStopped: () => stopped,
        setChild: (worker) => {
          child = worker;
        },
      }),
    )
    .finally(() => {
      reportStartup({ status: 'unknown' });
      registry.unregister(rootId, done);
    });
  const stop = () => {
    stopped = true;
    child?.stop();
  };
  if (!registry.register(rootId, { stopGracefully: stop, done }))
    throw new ServiceError('conflict', 'Run is already active or the registry is shutting down');
  begin();
  return { startup, done, stop };
}

function validateSupervisorInput(
  db: Database.Database,
  prepared: PreparedLaunch,
  inputBound: InputBound,
) {
  const detached = JSON.parse(strictV2Encode(prepared).json) as PreparedLaunch;
  validateStrictV2Initial(detached.snapshot, detached.checkpoints);
  if (
    (detached.snapshot.run.provider.provider !== 'openai' &&
      detached.snapshot.run.provider.provider !== 'anthropic' &&
      detached.snapshot.run.provider.provider !== 'litellm') ||
    !inputBound ||
    !Number.isSafeInteger(inputBound.tokensPerByte) ||
    inputBound.tokensPerByte < 1 ||
    !Number.isSafeInteger(inputBound.framingTokens) ||
    inputBound.framingTokens < 0
  )
    throw new Error('Strict v2 configured supervisor input rejected');
  const bound = {
    tokensPerByte: inputBound.tokensPerByte,
    framingTokens: inputBound.framingTokens,
  };
  const provider = detached.snapshot.run.provider;
  if (
    provider.provider !== 'openai' &&
    provider.provider !== 'anthropic' &&
    provider.provider !== 'litellm'
  )
    throw new Error('Strict v2 configured supervisor provider rejected');
  const key = environmentKey(provider.provider);
  if (
    !validateStrictProviderCredentialScope(provider.credentialScope, {
      provider: provider.provider,
      baseUrl: provider.baseUrl,
      apiKey: key,
    })
  )
    throw new Error('Strict v2 configured supervisor credential unavailable or changed');
  const environment = providerWorkerEnvironment(provider.provider);
  if (!db.open || db.inTransaction || !db.name || db.name === ':memory:')
    throw new Error('Strict v2 supervisor requires an open file database');
  const path = realpathSync(db.name);
  const file = statSync(path);
  if (!file.isFile() || file.nlink !== 1)
    throw new Error('Strict v2 supervisor requires a uniquely linked database');

  return { detached, bound, environment, path };
}

type WorkerInput = ReturnType<typeof validateSupervisorInput> & {
  db: Database.Database;
  reportStartup: (outcome: StartupOutcome) => void;
  isStopped: () => boolean;
  setChild: (child: ReturnType<typeof spawnStrictV2HandshakenExitWorker>) => void;
};

async function runConfiguredWorker(input: WorkerInput): Promise<Outcome> {
  const { db, detached, bound, environment, path, reportStartup, isStopped, setChild } = input;
  if (isStopped()) return { status: 'reservation_retained', reason: 'stopped' };
  const rootId = detached.snapshot.run.root.id;
  let child: ReturnType<typeof spawnStrictV2HandshakenExitWorker> | undefined;
  try {
    child = spawnStrictV2HandshakenExitWorker(
      { rootId, generation: 1 },
      process.execPath,
      [fileURLToPath(new URL('./strict-v2-supervised-child.js', import.meta.url))],
      { env: environment },
      5000,
      strictV2StartupWithAcknowledgement({
        databasePath: path,
        configured: detached,
        inputBound: bound,
      }),
      true,
      true,
    );
    setChild(child);
    const identity = await child.handshake;
    const acknowledgement = await strictV2StartupAcknowledgement(identity);
    reportStartup(acknowledgement);
    const exited = await child.exited;
    if (!exited || acknowledgement.status !== 'accepted')
      return {
        status: 'reservation_retained',
        reason: isStopped() ? 'stopped' : 'child_failed',
      } as const;
    // A configured worker ends `stopped` unasked only when a request could not be priced.
    const stopReason = isStopped() ? null : 'unpriced';
    return await settleConfiguredWorker(db, detached, identity, exited, stopReason);
  } catch {
    if (child) {
      child.stop('SIGKILL');
      await child.exited;
    }
    return {
      status: 'reservation_retained',
      reason: isStopped() ? 'stopped' : 'startup_failed',
    } as const;
  }
}

async function settleConfiguredWorker(
  db: Database.Database,
  detached: PreparedLaunch,
  identity: Awaited<ReturnType<typeof spawnStrictV2HandshakenExitWorker>['handshake']>,
  exited: NonNullable<Awaited<ReturnType<typeof spawnStrictV2HandshakenExitWorker>['exited']>>,
  stopReason: StrictV2StopReason,
): Promise<Outcome> {
  const provider = detached.snapshot.run.provider;
  const binding = {
    rootId: identity.rootId,
    generation: identity.generation,
    workerPid: identity.pid,
    processIdentity: identity.processIdentity,
    handshakeNonceId: identity.handshakeId,
  };
  let result: ReturnType<typeof settleStrictV2ConfiguredDirect> | undefined;
  const settled = await useStrictV2ExitAuthorization(exited, binding, async () => {
    const settle =
      provider.provider === 'litellm'
        ? settleStrictV2ConfiguredProxy
        : settleStrictV2ConfiguredDirect;
    result = settle(
      db,
      binding,
      { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      provider.credentialScope,
      stopReason,
    );
    return true;
  });
  if (settled && result)
    return { status: 'settled', workerStatus: result.status, spendUsd: result.spendUsd };
  return { status: 'reservation_retained', reason: 'settlement_unconfirmed' };
}
