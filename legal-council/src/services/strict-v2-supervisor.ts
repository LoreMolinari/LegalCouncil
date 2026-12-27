import { realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import type { StrictV2Decision } from '../db/strict-v2-decisions.js';
import { settleStrictV2OfflineMock } from '../db/strict-v2-root-settlement.js';
import { validateStrictV2Initial } from '../engine/strict-v2-initial-validator.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { providerWorkerEnvironment } from './credentials.js';
import { ServiceError } from './errors.js';
import type { LaunchRegistry } from './launch-registry.js';
import {
  spawnStrictV2HandshakenExitWorker,
  useStrictV2ExitAuthorization,
} from './strict-v2-exit.js';
import type { prepareStrictV2MockLaunch } from './strict-v2-launch-preparation.js';
import {
  strictV2StartupAcknowledgement,
  strictV2StartupWithAcknowledgement,
} from './strict-v2-startup-protocol.js';

type PreparedLaunch = ReturnType<typeof prepareStrictV2MockLaunch>;

type SupervisedOutcome =
  | {
      status: 'reservation_retained';
      reason:
        'child_exited' | 'child_failed' | 'startup_failed' | 'stopped' | 'settlement_unconfirmed';
    }
  | { status: 'settled'; workerStatus: 'completed' | 'stopped' | 'stopped_at_cap' | 'errored' };

type SupervisedState = {
  stopped: boolean;
  child?: ReturnType<typeof spawnStrictV2HandshakenExitWorker>;
};

type StartupOutcome =
  { status: 'accepted' } | { status: 'rejected'; code: 'budget_exceeded' } | { status: 'unknown' };

function prepareMockSupervisor(db: Database.Database, prepared: PreparedLaunch) {
  const detached = JSON.parse(strictV2Encode(prepared).json) as PreparedLaunch;
  validateStrictV2Initial(detached.snapshot, detached.checkpoints);
  const provider = detached.snapshot.run.provider;
  if (
    provider.provider !== 'mock' ||
    provider.model !== 'mock' ||
    provider.baseUrl !== '' ||
    provider.credentialScope !== '' ||
    detached.snapshot.pricing.inputUsdPerMillion !== 0 ||
    detached.snapshot.pricing.outputUsdPerMillion !== 0
  )
    throw new Error('Strict v2 supervisor requires an offline mock');
  return { detached, path: supervisorDatabasePath(db) };
}

function supervisorDatabasePath(db: Database.Database): string {
  if (!db.open || db.inTransaction || !db.name || db.name === ':memory:')
    throw new Error('Strict v2 supervisor requires an open file database');
  const path = realpathSync(db.name);
  const file = statSync(path);
  if (!file.isFile() || file.nlink !== 1)
    throw new Error('Strict v2 supervisor requires a uniquely linked database');
  return path;
}

async function runSupervisedMockChild(
  state: SupervisedState,
  path: string,
  binding: { rootId: string; generation: number },
  startup: object,
  reportStartup: (outcome: StartupOutcome) => void,
  workerScript: './strict-v2-supervised-child.js' | './strict-v2-mock-resume-process.js',
  settle?: { db: Database.Database },
): Promise<SupervisedOutcome> {
  if (state.stopped) return { status: 'reservation_retained', reason: 'stopped' };
  try {
    state.child = spawnStrictV2HandshakenExitWorker(
      binding,
      process.execPath,
      [fileURLToPath(new URL(workerScript, import.meta.url))],
      { env: providerWorkerEnvironment('mock') },
      5000,
      strictV2StartupWithAcknowledgement({ databasePath: path, ...startup }),
      true,
      settle !== undefined,
    );
    let identity: Awaited<typeof state.child.handshake>;
    try {
      identity = await state.child.handshake;
    } catch {
      await state.child.exited;
      return {
        status: 'reservation_retained',
        reason: state.stopped ? 'stopped' : 'startup_failed',
      };
    }
    let acknowledgement: Awaited<ReturnType<typeof strictV2StartupAcknowledgement>>;
    try {
      acknowledgement = await strictV2StartupAcknowledgement(identity);
      reportStartup(acknowledgement);
    } catch {
      state.child.stop('SIGKILL');
      await state.child.exited;
      return {
        status: 'reservation_retained',
        reason: state.stopped ? 'stopped' : 'startup_failed',
      };
    }
    const authorization = await state.child.exited;
    if (settle && authorization && acknowledgement.status === 'accepted') {
      return await settleSupervisedMockChild(settle.db, identity, authorization);
    }
    return {
      status: 'reservation_retained',
      reason: state.stopped ? 'stopped' : authorization ? 'child_exited' : 'child_failed',
    };
  } catch {
    if (state.child) {
      state.child.stop();
      await state.child.exited;
    }
    return { status: 'reservation_retained', reason: state.stopped ? 'stopped' : 'startup_failed' };
  }
}

async function settleSupervisedMockChild(
  db: Database.Database,
  identity: Awaited<ReturnType<typeof spawnStrictV2HandshakenExitWorker>['handshake']>,
  authorization: NonNullable<
    Awaited<ReturnType<typeof spawnStrictV2HandshakenExitWorker>['exited']>
  >,
): Promise<SupervisedOutcome> {
  let result: ReturnType<typeof settleStrictV2OfflineMock> | undefined;
  const binding = {
    rootId: identity.rootId,
    generation: identity.generation,
    workerPid: identity.pid,
    processIdentity: identity.processIdentity,
    handshakeNonceId: identity.handshakeId,
  };
  const settled = await useStrictV2ExitAuthorization(authorization, binding, async () => {
    result = settleStrictV2OfflineMock(db, binding, {
      replay: replayStrictV2Generations,
      verify: verifyStrictV2GenerationHistory,
    });
    return true;
  });
  if (settled && result) return { status: 'settled', workerStatus: result.status };
  return { status: 'reservation_retained', reason: 'settlement_unconfirmed' };
}

/**
 * Start the experimental offline worker under the owner's registry. Registration precedes
 * process creation. Settlement is opt-in and requires authenticated clean exit and
 * successful durable drain and offline replay, including after a graceful stop.
 * An uncertain exit, drain, or replay retains the reservation.
 * The registry tracks the child and settlement, including after a shutdown timeout.
 */
export function superviseStrictV2MockLaunch(
  registry: LaunchRegistry,
  db: Database.Database,
  prepared: PreparedLaunch,
  options?: { settleAfterCleanExit: true },
): { startup: Promise<StartupOutcome>; done: Promise<SupervisedOutcome>; stop(): void } {
  const { detached, path } = prepareMockSupervisor(db, prepared);
  const rootId = detached.snapshot.run.root.id;
  const state: SupervisedState = { stopped: false };
  let reportStartup!: (outcome: StartupOutcome) => void;
  const startup = new Promise<StartupOutcome>((resolve) => {
    reportStartup = resolve;
  });
  let begin!: () => void;
  const ready = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const done: Promise<SupervisedOutcome> = ready
    .then(() =>
      runSupervisedMockChild(
        state,
        path,
        { rootId, generation: 1 },
        { prepared: detached },
        reportStartup,
        './strict-v2-supervised-child.js',
        options?.settleAfterCleanExit === true ? { db } : undefined,
      ),
    )
    .finally(() => {
      reportStartup({ status: 'unknown' });
      registry.unregister(rootId, done);
    });
  const stop = () => {
    state.stopped = true;
    state.child?.stop();
  };
  if (!registry.register(rootId, { stopGracefully: stop, done }))
    throw new ServiceError('conflict', 'Run is already active or the registry is shutting down');
  begin();
  return { startup, done, stop };
}

/**
 * Supervise an offline resume with child-derived IPC ownership. The caller supplies
 * approval and the expected generation, never worker identity or a settlement claim.
 * Opt-in settlement requires the exact child's clean exit, durable drain, and full replay.
 */
export function superviseStrictV2MockResume(
  registry: LaunchRegistry,
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  generation: number,
  options?: { settleAfterCleanExit: true },
  startupIntentNonce?: string,
): { startup: Promise<StartupOutcome>; done: Promise<SupervisedOutcome>; stop(): void } {
  const detached = JSON.parse(strictV2Encode(approval).json) as StrictV2Decision['approval'];
  if (
    typeof detached.rootId !== 'string' ||
    !detached.rootId ||
    detached.rootId.length > 512 ||
    detached.rootId.trim() !== detached.rootId ||
    !Number.isSafeInteger(generation) ||
    generation < 2
  )
    throw new Error('Invalid strict v2 mock resume binding');
  const path = supervisorDatabasePath(db);
  const rootId = detached.rootId;
  const state: SupervisedState = { stopped: false };
  let reportStartup!: (outcome: StartupOutcome) => void;
  const startup = new Promise<StartupOutcome>((resolve) => {
    reportStartup = resolve;
  });
  let begin!: () => void;
  const ready = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const done: Promise<SupervisedOutcome> = ready
    .then(() =>
      runSupervisedMockChild(
        state,
        path,
        { rootId, generation },
        { approval: detached, generation, startupIntentNonce },
        reportStartup,
        './strict-v2-mock-resume-process.js',
        options?.settleAfterCleanExit === true ? { db } : undefined,
      ),
    )
    .finally(() => {
      reportStartup({ status: 'unknown' });
      registry.unregister(rootId, done);
    });
  const stop = () => {
    state.stopped = true;
    state.child?.stop();
  };
  if (!registry.register(rootId, { stopGracefully: stop, done }))
    throw new ServiceError('conflict', 'Run is already active or the registry is shutting down');
  begin();
  return { startup, done, stop };
}
