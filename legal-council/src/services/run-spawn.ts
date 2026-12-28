/** Strict-v2 production launches are supervised in child processes. */

import type Database from 'better-sqlite3';
import { getRunById } from '../db/runs.js';
import { strictMockTestControls } from '../engine/strict-mock-transport.js';
import type { RunModel } from './run-providers.js';
import type { CostEvent, ProgressEvent } from '../types/engine.js';
import type { LaunchOutcome } from './run-finish.js';
import type { LaunchRegistry } from './launch-registry.js';
import { ServiceError } from './errors.js';
import { startStrictV2MockLaunch } from './strict-v2-launch-adapter.js';
import { listOutcomes } from './run-reads.js';
import { readConfig } from './settings.js';
import { prepareStrictV2ConfiguredLaunch } from './strict-v2-configured-preparation.js';
import { superviseStrictV2ConfiguredLaunch } from './strict-v2-configured-supervisor.js';
import { observeStrictV2Progress } from './strict-v2-progress.js';
import { loadProcedureById } from '../engine/procedure-loader.js';
import { STRICT_MAX_INPUT_TOKENS } from '../engine/strict-v2-pricing-window.js';
import { resolveLaunchCap } from './run-setup.js';
import { assertCapCoversOneCall, strictLaunchWindow } from './run-estimate.js';

/** Progress of a launch, as the CLI and the API see it. */
export type RunProgressEvent = ProgressEvent;

/** Cost of one provider call, in USD (an estimate from the price table, not a provider charge). */
export type RunCostEvent = CostEvent;

export interface LaunchOptions {
  /** The launch registry of this process (the API server's, or a fresh one per CLI invocation). */
  registry: LaunchRegistry;
  /** Overrides the cap stored when the run was created. */
  capUsd?: number;
  /** Unsupported for new launches; retained only so callers receive a clear validation error. */
  provider?: RunModel;
  onProgress?: (event: RunProgressEvent) => void;
  onCost?: (event: RunCostEvent) => void;
}

export interface LaunchHandle {
  runId: string;
  /** Resolves after persistence; rejects if a strict launch cannot confirm settlement. */
  done: Promise<LaunchOutcome>;
  /** Ask the run to stop at its next turn boundary. */
  stop(): void;
}

function observeConfiguredLaunch(
  db: Database.Database,
  runId: string,
  options: LaunchOptions,
  cap: number,
) {
  return observeStrictV2Progress({
    db,
    rootId: runId,
    generation: 1,
    cap,
    onProgress: (event) => {
      try {
        options.onProgress?.(event);
      } catch {
        return;
      }
    },
    onCost: (event) => {
      try {
        options.onCost?.(event);
      } catch {
        return;
      }
    },
    onError: () => {},
  });
}

/**
 * A window shorter than the run would fail every call after the next UTC midnight. An unknown
 * run or procedure gets the shortest estimate; preparation then reports it.
 */
function configuredPricingWindow(db: Database.Database, runId: string) {
  const run = getRunById(db, runId);
  const procedure = run && loadProcedureById(run.procedure_id);
  const config = readConfig(db);
  const window = strictLaunchWindow(
    config.default_provider.value,
    config.default_model.value.trim(),
    { nRuns: run?.n_runs ?? 1, actorsPerTurn: procedure?.roles.length ?? 1 },
  );
  return { ...window, maxInputTokens: STRICT_MAX_INPUT_TOKENS };
}

function validateConfiguredLaunchOptions(options: LaunchOptions): void {
  if (options.provider !== undefined)
    throw new ServiceError(
      'validation',
      'Strict v2 configured launch does not accept a provider override',
    );
  if (
    (options.onProgress !== undefined && typeof options.onProgress !== 'function') ||
    (options.onCost !== undefined && typeof options.onCost !== 'function')
  )
    throw new ServiceError('validation', 'Strict v2 launch callbacks are incompatible');
}

async function configuredLaunchHandle(
  db: Database.Database,
  runId: string,
  worker: ReturnType<typeof superviseStrictV2ConfiguredLaunch>,
  completion: ReturnType<typeof superviseStrictV2ConfiguredLaunch>['done'],
): Promise<LaunchHandle> {
  const startup = await worker.startup.catch(() => ({ status: 'unknown' as const }));
  if (startup.status !== 'accepted') {
    worker.stop();
    await completion;
    if (startup.status === 'rejected')
      throw new ServiceError(
        'budget_exceeded',
        'Launching this run would exceed the estimated global budget.',
      );
    throw new ServiceError(
      'precondition',
      'Strict v2 configured launch acknowledgement unavailable; any committed reservation remains held',
    );
  }
  const done: Promise<LaunchOutcome> = completion.then((result) => {
    if (result.status !== 'settled')
      throw new ServiceError(
        'precondition',
        `Strict v2 configured launch did not settle (${result.reason}); the reservation remains held`,
      );
    const run = getRunById(db, runId);
    if (!run || run.status !== result.workerStatus)
      throw new ServiceError('precondition', 'Strict v2 settlement could not be verified');
    return {
      runId,
      status: result.workerStatus,
      total_spend_usd: result.spendUsd,
      outcome_count: listOutcomes(db, runId).length,
      error_message: run.error_message,
    };
  });
  void done.catch(() => undefined);
  return { runId, done, stop: worker.stop };
}

/**
 * Input-token bounds and proxy estimates are not guarantees of billing.
 * Unconfirmed settlement retains the reservation and never falls back to the legacy finisher.
 */
export async function startProductionStrictV2ConfiguredLaunch(
  db: Database.Database,
  runId: string,
  options: LaunchOptions,
  provider: 'openai' | 'anthropic' | 'litellm',
  log: (message: string) => void = () => {},
): Promise<LaunchHandle> {
  validateConfiguredLaunchOptions(options);
  if (readConfig(db).default_provider.value !== provider)
    throw new ServiceError('precondition', 'Provider configuration changed during launch');
  const { validFrom, ...window } = configuredPricingWindow(db, runId);
  const run = getRunById(db, runId);
  // Preparation reports a run that is missing or not pending.
  if (run?.status === 'pending') {
    const cap = resolveLaunchCap(runId, run.cost_cap_usd, options.capUsd);
    assertCapCoversOneCall(cap, provider, readConfig(db).default_model.value.trim(), {
      validFrom,
      validThrough: window.validThrough,
    });
  }
  const prepared = await prepareStrictV2ConfiguredLaunch(
    db,
    runId,
    options.registry,
    window,
    options.capUsd,
    log,
  );
  if (
    readConfig(db).default_provider.value !== provider ||
    prepared.snapshot.run.provider.provider !== provider ||
    (options.capUsd !== undefined && prepared.snapshot.run.root.cost_cap_usd !== options.capUsd)
  )
    throw new ServiceError(
      'precondition',
      'Provider configuration or cost cap changed during launch',
    );
  const observer = observeConfiguredLaunch(
    db,
    runId,
    options,
    prepared.snapshot.run.root.cost_cap_usd,
  );
  let worker: ReturnType<typeof superviseStrictV2ConfiguredLaunch>;
  try {
    worker = superviseStrictV2ConfiguredLaunch(options.registry, db, prepared, {
      tokensPerByte: 1,
      framingTokens: 100,
    });
  } catch (error) {
    observer.close();
    throw error;
  }
  const completion = worker.done.finally(() => observer.close());
  return configuredLaunchHandle(db, runId, worker, completion);
}

/**
 * A missing mock settlement is never passed to the legacy finisher: its reservation
 * and strict evidence must remain untouched.
 */
export async function startProductionStrictV2MockLaunch(
  db: Database.Database,
  runId: string,
  options: LaunchOptions,
): Promise<LaunchHandle> {
  if (options.provider !== undefined) {
    throw new ServiceError(
      'validation',
      'Strict v2 mock launch does not accept a provider override',
    );
  }
  // Validates the test-only controls; outside NODE_ENV=test they are ignored (empty).
  try {
    strictMockTestControls(process.env);
  } catch {
    throw new ServiceError('precondition', 'Invalid strict mock test controls');
  }
  const worker = await startStrictV2MockLaunch(
    db,
    runId,
    {
      registry: options.registry,
      capUsd: options.capUsd,
      onProgress: options.onProgress,
      onCost: options.onCost,
    },
    { afterCleanExit: true },
  );
  const done: Promise<LaunchOutcome> = worker.done.then((result) => {
    if (result.status !== 'settled') {
      throw new ServiceError(
        'precondition',
        `Strict v2 launch did not settle (${result.reason}); the reservation remains held`,
      );
    }
    const run = getRunById(db, runId);
    if (!run || run.status !== result.workerStatus) {
      throw new ServiceError('precondition', 'Strict v2 settlement could not be verified');
    }
    return {
      runId,
      status: result.workerStatus,
      total_spend_usd: 0,
      outcome_count: listOutcomes(db, runId).length,
      error_message: run.error_message,
    };
  });
  void done.catch(() => undefined);
  return { runId, done, stop: worker.stop };
}
