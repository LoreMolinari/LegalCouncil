import { realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { assertAdmissionSchema } from '../db/strict-v2-admission-schema.js';
import { canonicalJson } from '../db/strict-v2-canonical.js';
import { findStrictV2Decision, type StrictV2Decision } from '../db/strict-v2-decisions.js';
import { strictV2ExecutionGuardKey } from '../db/strict-v2-execution-claim.js';
import { cancelStrictV2StartupIntent } from '../db/strict-v2-startup-intent.js';
import {
  settleStrictV2ConfiguredDirect,
  settleStrictV2ConfiguredProxy,
} from '../db/strict-v2-root-settlement.js';
import { encodeStrictApprovalTerms } from '../db/strict-approval-terms.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';
import type { ResumeApproval } from '../types/run-resume.js';
import type { ProviderSnapshot } from '../types/run-store.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { environmentKey, providerWorkerEnvironment } from './credentials.js';
import { ServiceError } from './errors.js';
import type { LaunchRegistry } from './launch-registry.js';
import { validateStrictProviderCredentialScope } from './strict-provider-credential-scope.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-experimental.js';
import { checkStrictV2ConfiguredResume } from './strict-v2-configured-resume-admission.js';
import { prepareStrictV2ResumePreview } from './strict-v2-resume-preview.js';
import {
  claimDurableStrictV2PendingResume,
  inspectStrictV2PendingResume,
  releaseStrictV2PendingResume,
} from './strict-v2-resume-pending.js';
import {
  spawnStrictV2HandshakenExitWorker,
  useStrictV2ExitAuthorization,
} from './strict-v2-exit.js';
import {
  strictV2StartupAcknowledgement,
  strictV2StartupWithAcknowledgement,
} from './strict-v2-startup-protocol.js';

type Bound = Readonly<{ tokensPerByte: number; framingTokens: number }>;
type Startup =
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
type Terms = StrictV2Decision['approval'];
type Worker = ReturnType<typeof spawnStrictV2HandshakenExitWorker>;
type WorkerState = { stopped: boolean; child?: Worker };
type WorkerInput = {
  db: Database.Database;
  rootId: string;
  generation: number;
  path: string;
  terms: Terms;
  credentialScope: string;
  provider: ProviderSnapshot;
  bound: Bound;
  environment: NodeJS.ProcessEnv;
  startupIntentNonce: string;
};

function resumeTerms(rootId: string, approval: ResumeApproval): Terms {
  try {
    encodeStrictApprovalTerms(rootId, approval);
  } catch (error) {
    throw new ServiceError('validation', 'Invalid resume approval terms', { cause: error });
  }
  const terms = JSON.parse(
    strictV2Encode({ version: 2, rootId, ...approval }).json,
  ) as StrictV2Decision['approval'];
  if ([rootId, terms.requestId, terms.previewToken].some((value) => value.length > 512))
    throw new ServiceError('validation', 'Invalid resume approval identity');
  return terms;
}

function supervisorInput(db: Database.Database, inputBound: Bound) {
  if (!db.open || db.inTransaction || !db.name || db.name === ':memory:')
    throw new Error('Strict v2 supervisor requires an open file database');
  const path = realpathSync(db.name);
  const file = statSync(path);
  if (!file.isFile() || file.nlink !== 1)
    throw new Error('Strict v2 supervisor requires a uniquely linked database');
  if (
    !inputBound ||
    !Number.isSafeInteger(inputBound.tokensPerByte) ||
    inputBound.tokensPerByte < 1 ||
    !Number.isSafeInteger(inputBound.framingTokens) ||
    inputBound.framingTokens < 0
  )
    throw new Error('Invalid configured resume input bound');
  const bound = {
    tokensPerByte: inputBound.tokensPerByte,
    framingTokens: inputBound.framingTokens,
  };
  return { path, bound };
}

function inspectResume(
  db: Database.Database,
  terms: Terms,
  pendingKey: string,
  credentialScope: string,
) {
  const rootId = terms.rootId;
  const binding = {
    engineRevision: 'strict-worker-v1' as const,
    pricingVersion: 'token-v1' as const,
    credentialScope,
  };
  const inspection = db
    .transaction(() => {
      assertAdmissionSchema(db);
      const prior = findStrictV2Decision(db, rootId, terms.requestId);
      const unresolved = inspectStrictV2PendingResume(pendingKey, terms);
      if (prior) {
        if (canonicalJson(prior.approval) !== canonicalJson(terms))
          throw new ServiceError(
            'conflict',
            'Resume request ID already has different approval terms',
          );
        return { prior };
      }
      if (unresolved)
        throw new ServiceError(
          'conflict',
          'Configured resume outcome is unknown; retain the original request',
        );
      const preview = prepareStrictV2ResumePreview(db, rootId, binding);
      const { state } = adaptVerifiedStrictV2GenerationHistory(db, rootId, binding);
      const generation = (state.attempts.at(-1)?.generation ?? 0) + 1;
      if (
        !preview.cleanBoundary ||
        preview.previewToken !== terms.previewToken ||
        preview.lifetimeCapUsd !== terms.approvedCapUsd
      )
        throw new ServiceError('conflict', 'Configured resume preview is stale or ineligible');
      checkStrictV2ConfiguredResume(db, rootId, generation, binding);
      return { generation, provider: state.snapshot.run.provider };
    })
    .deferred();
  return inspection;
}

function childEnvironment(provider: ProviderSnapshot, credentialScope: string) {
  const key = environmentKey(provider.provider);
  if (
    !validateStrictProviderCredentialScope(credentialScope, {
      provider: provider.provider,
      baseUrl: provider.baseUrl,
      apiKey: key,
    })
  )
    throw new Error('Configured resume credential changed');
  return providerWorkerEnvironment(provider.provider);
}

async function runConfiguredResumeWorker(
  input: WorkerInput,
  state: WorkerState,
  report: (result: Startup) => void,
): Promise<Outcome> {
  if (state.stopped) return { status: 'reservation_retained', reason: 'stopped' };
  try {
    state.child = spawnStrictV2HandshakenExitWorker(
      { rootId: input.rootId, generation: input.generation },
      process.execPath,
      [fileURLToPath(new URL('./strict-v2-configured-resume-process.js', import.meta.url))],
      { env: input.environment },
      5000,
      strictV2StartupWithAcknowledgement({
        databasePath: input.path,
        approval: input.terms,
        generation: input.generation,
        credentialScope: input.credentialScope,
        inputBound: input.bound,
        startupIntentNonce: input.startupIntentNonce,
      }),
      true,
      true,
    );
    const identity = await state.child.handshake;
    const acknowledgement = await strictV2StartupAcknowledgement(identity);
    report(acknowledgement);
    const exited = await state.child.exited;
    if (!exited || acknowledgement.status !== 'accepted')
      return {
        status: 'reservation_retained',
        reason: state.stopped ? 'stopped' : 'child_failed',
      };
    return await settleConfiguredResumeWorker(input, identity, exited);
  } catch {
    if (state.child) {
      state.child.stop('SIGKILL');
      await state.child.exited;
    }
    return {
      status: 'reservation_retained',
      reason: state.stopped ? 'stopped' : 'startup_failed',
    };
  }
}

async function settleConfiguredResumeWorker(
  input: WorkerInput,
  identity: Awaited<Worker['handshake']>,
  exited: NonNullable<Awaited<Worker['exited']>>,
): Promise<Outcome> {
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
      input.provider.provider === 'litellm'
        ? settleStrictV2ConfiguredProxy
        : settleStrictV2ConfiguredDirect;
    result = settle(
      input.db,
      binding,
      { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      input.credentialScope,
    );
    return true;
  });
  if (settled && result)
    return { status: 'settled', workerStatus: result.status, spendUsd: result.spendUsd };
  return { status: 'reservation_retained', reason: 'settlement_unconfirmed' };
}

function superviseConfiguredResume(registry: LaunchRegistry, input: WorkerInput) {
  const rootId = input.rootId;
  const state: WorkerState = { stopped: false };
  let report!: (result: Startup) => void;
  const startup = new Promise<Startup>((resolve) => {
    report = resolve;
  });
  let begin!: () => void;
  const ready = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const done: Promise<Outcome> = ready
    .then(() => runConfiguredResumeWorker(input, state, report))
    .finally(() => {
      report({ status: 'unknown' });
      registry.unregister(rootId, done);
    });
  const stop = () => {
    state.stopped = true;
    state.child?.stop();
  };
  if (!registry.register(rootId, { stopGracefully: stop, done })) {
    throw new ServiceError('conflict', 'Run is already active or the registry is shutting down');
  }
  begin();
  return { startup, done, stop };
}

export async function startExperimentalConfiguredResume(
  db: Database.Database,
  rootId: string,
  approval: ResumeApproval,
  registry: LaunchRegistry,
  credentialScope: string,
  inputBound: Bound,
): Promise<
  | { status: 'existing_unverified'; decision: StrictV2Decision }
  | { status: 'started'; generation: number; done: Promise<Outcome>; stop(): void }
  | { status: 'outcome_unknown'; done: Promise<Outcome>; stop(): void }
> {
  const terms = resumeTerms(rootId, approval);
  const { path, bound } = supervisorInput(db, inputBound);
  const pendingKey = strictV2ExecutionGuardKey(db, rootId);
  const inspection = inspectResume(db, terms, pendingKey, credentialScope);
  if ('prior' in inspection && inspection.prior)
    return { status: 'existing_unverified', decision: inspection.prior };
  if (!('generation' in inspection) || !inspection.provider)
    throw new Error('Configured resume inspection unavailable');
  const { generation, provider } = inspection;
  const environment = childEnvironment(provider, credentialScope);
  const intent = claimDurableStrictV2PendingResume(db, pendingKey, terms);
  let worker: ReturnType<typeof superviseConfiguredResume>;
  try {
    worker = superviseConfiguredResume(registry, {
      db,
      rootId,
      generation,
      path,
      terms,
      credentialScope,
      provider,
      bound,
      environment,
      startupIntentNonce: intent,
    });
  } catch (error) {
    cancelStrictV2StartupIntent(db, terms, intent);
    releaseStrictV2PendingResume(pendingKey, terms);
    throw error;
  }
  const { startup, done, stop } = worker;
  const outcome = await startup;
  if (outcome.status === 'accepted') {
    releaseStrictV2PendingResume(pendingKey, terms);
    return { status: 'started', generation, done, stop };
  }
  if (outcome.status === 'rejected') {
    releaseStrictV2PendingResume(pendingKey, terms);
    await done;
    throw new ServiceError('budget_exceeded', 'Configured resume exceeds the global budget');
  }
  return { status: 'outcome_unknown', done, stop };
}
