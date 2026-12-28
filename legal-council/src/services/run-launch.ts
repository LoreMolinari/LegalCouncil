/**
 * Launching and stopping simulation runs. `startLaunch` uses supervised strict-v2 workers.
 * `validateLaunch` supplies validated inputs for their frozen launch snapshot. The legacy
 * `reserveAndCreateChildren` and `spawnRun` test seams live in `legacy-run-launch.ts` and
 * `legacy-run-spawn.ts`; production launches do not call them or fall back to them.
 */

import type Database from 'better-sqlite3';
import { getCaseById } from '../db/cases.js';
import { getRunById, getStoredSetup } from '../db/runs.js';
import { GlobalBudgetExceeded, assertWithinGlobalBudget } from '../db/global-budget-check.js';
import { nowIso } from '../db/utils.js';
import type { Run } from '../db/types.js';
import type { ProcedureDefinition, SimulationProfile } from '../types/engine.js';
import { parseGlobalBudget } from '../types/global-budget.js';
import { isLaunchProvider } from './credentials.js';
import { readConfig } from './settings.js';
import { ServiceError } from './errors.js';
import { parseStoredRunJson } from './stored-json.js';
import { MAX_COST_CAP_USD, findProcedure, parseProfile, validateAxes } from './run-setup.js';
import { requireFinalizedDossier } from './run-estimate.js';
import {
  DIRECT_ENDPOINTS,
  modelFromSettings,
  primeProviderKeys,
  type RunModel,
} from './run-providers.js';
import {
  startProductionStrictV2ConfiguredLaunch,
  startProductionStrictV2MockLaunch,
  type LaunchHandle,
  type LaunchOptions,
} from './run-spawn.js';
import type { LaunchRegistry } from './launch-registry.js';
export type { LaunchHandle, LaunchOptions, RunProgressEvent, RunCostEvent } from './run-spawn.js';
import { fingerprintLaunchDossier } from './launch-dossier.js';
import { procedureForProfile } from '../engine/procedure-loader.js';

export type { RunModel } from './run-providers.js';

/** Validated run inputs shared by strict snapshot preparation and the legacy test seam. */
export interface ValidatedLaunch {
  registry: LaunchRegistry;
  run: Run;
  procedure: ProcedureDefinition;
  profile: SimulationProfile;
  axes: unknown;
  storedProfileJson: string;
  storedCostEstimate: number;
  dossierFingerprint: string;
  cap: number;
  provider: RunModel;
  startedAt: string;
}

/**
 * Validate inputs for strict-v2 snapshot preparation. A configured provider's keys are primed from
 * one settings reading, so a concurrent settings change cannot prime one provider's keys and
 * launch on another.
 */
export async function validateLaunch(
  db: Database.Database,
  runId: string,
  options: LaunchOptions,
  log: (message: string) => void,
): Promise<ValidatedLaunch> {
  const settingsReading = options.provider ? undefined : readConfig(db);
  const sampledProvider = settingsReading?.default_provider.value;
  if (sampledProvider !== undefined && isLaunchProvider(sampledProvider)) {
    await primeProviderKeys(db, sampledProvider, log);
  }
  if (options.registry.isClosing) {
    throw new ServiceError(
      'conflict',
      'The server is shutting down. Launches are refused until it restarts.',
    );
  }
  const run = getRunById(db, runId);
  if (!run) throw new ServiceError('not_found', `Run not found: ${runId}`);
  assertLaunchStatus(run, runId, options.registry);
  if (!getCaseById(db, run.case_id)) {
    throw new ServiceError('not_found', `Case not found: ${run.case_id}`);
  }
  const dossier = requireFinalizedDossier(db, run.case_id);
  const procedure = findProcedure(run.procedure_id);
  const stored = getStoredSetup(db, runId);
  const cap = options.capUsd ?? stored.cost_cap_usd;
  if (!(cap > 0) || cap > MAX_COST_CAP_USD) {
    throw new ServiceError(
      'validation',
      `The run has no valid cost cap (positive, up to ${MAX_COST_CAP_USD})`,
    );
  }
  const provider = options.provider ?? modelFromSettings(settingsReading ?? readConfig(db));
  const profile = parseStoredRunJson(
    runId,
    'profile',
    stored.profile_json || '{}',
  ) as SimulationProfile;
  parseProfile(profile);
  const axes = parseStoredRunJson(runId, 'axes', run.axes_json);
  validateAxes(axes, false);
  return {
    registry: options.registry,
    run,
    procedure: procedureForProfile(procedure, profile),
    profile,
    axes,
    storedProfileJson: stored.profile_json,
    storedCostEstimate: stored.cost_estimate_usd,
    dossierFingerprint: fingerprintLaunchDossier(dossier),
    cap,
    provider,
    startedAt: nowIso(),
  };
}

function assertLaunchStatus(run: Run, runId: string, registry: LaunchRegistry): void {
  if (registry.has(runId) || run.status === 'running') {
    throw new ServiceError('conflict', `Run ${runId} is already running`);
  }
  if (run.parent_run_id !== null) {
    throw new ServiceError('conflict', `Run ${runId} is a child; only root runs can be launched`);
  }
  if (run.status !== 'pending') {
    throw new ServiceError(
      'conflict',
      `Run ${runId} is ${run.status}; only pending runs can be launched`,
    );
  }
}

/**
 * Resolve the effective global budget from settings and run the one database budget check.
 * Call inside the reservation's immediate transaction. An invalid budget fails closed; an
 * over-budget launch is refused as `budget_exceeded`. Returns the budget that was enforced.
 */
export function assertLaunchWithinGlobalBudget(db: Database.Database, cap: number): number {
  const budget = parseGlobalBudget(readConfig(db).global_budget_usd.value);
  try {
    assertWithinGlobalBudget(db, cap, budget);
  } catch (error) {
    if (!(error instanceof GlobalBudgetExceeded)) throw error;
    throw new ServiceError(
      'budget_exceeded',
      `Launching this run would exceed the estimated global budget of ${budget} USD (${error.reservedUsd} USD of estimated caps is already reserved by running simulations). Costs are estimates, not provider charges.`,
    );
  }
  return budget;
}

/**
 * Start a run. Validation failures reject; execution continues in the background and is reported
 * through `done`.
 */
export async function startLaunch(
  db: Database.Database,
  runId: string,
  options: LaunchOptions,
  log: (message: string) => void = () => {},
): Promise<LaunchHandle> {
  if (options.provider !== undefined) {
    throw new ServiceError(
      'validation',
      'New strict launches do not accept a provider override; configure a supported provider in settings',
    );
  }
  const configured = readConfig(db).default_provider.value;
  if (configured === 'mock') return startProductionStrictV2MockLaunch(db, runId, options);
  if (configured === 'openai' || configured === 'anthropic' || configured === 'litellm')
    return startProductionStrictV2ConfiguredLaunch(db, runId, options, configured, log);
  throw new ServiceError(
    'precondition',
    `Runs can use openai, anthropic, litellm or mock; the selected provider is "${configured}". Change it in Settings.`,
  );
}

/** Where a launch sends its calls: what the user confirms alongside the cost. */
export interface LaunchDestination {
  provider: string;
  model: string;
  baseUrl: string;
}

/**
 * The destination the settings select. The mock provider ignores the model and calls no endpoint,
 * so it is always `mock` with an empty URL.
 */
export function launchDestinationFor(config: {
  default_provider: string;
  default_model: string;
  litellm_base_url?: string | null;
}): LaunchDestination {
  const provider = config.default_provider;
  if (provider === 'mock') return { provider, model: 'mock', baseUrl: '' };
  const baseUrl =
    provider === 'litellm'
      ? (config.litellm_base_url ?? '').trim()
      : (DIRECT_ENDPOINTS[provider] ?? '');
  return { provider, model: config.default_model.trim(), baseUrl };
}

/** The destination a launch started now would use. */
export function currentLaunchDestination(db: Database.Database): LaunchDestination {
  const settings = readConfig(db);
  return launchDestinationFor({
    default_provider: settings.default_provider.value,
    default_model: settings.default_model.value,
    litellm_base_url: settings.litellm_base_url.value,
  });
}

/**
 * Refuse a launch whose confirmed destination is not the one the settings now select. Call it in
 * the same tick as `startLaunch`, which reads the settings again before its first await.
 */
export function assertLaunchDestination(
  db: Database.Database,
  expected: Partial<LaunchDestination>,
): void {
  const current = currentLaunchDestination(db);
  if (
    expected.provider !== current.provider ||
    expected.model !== current.model ||
    expected.baseUrl !== current.baseUrl
  ) {
    throw new ServiceError(
      'consent_required',
      'The provider, model or endpoint in Settings is not the one confirmed for this launch. Refresh the estimate and confirm the current destination.',
    );
  }
}

/** Ask an active run in this registry to stop. */
export function requestStop(registry: LaunchRegistry, runId: string): void {
  const active = registry.get(runId);
  if (!active) {
    throw new ServiceError('conflict', `Run ${runId} is not active in this process`);
  }
  active.stopGracefully();
}

/**
 * Stop every active run in the registry and wait for them to persist, up to `timeoutMs`. A run
 * still inside a provider call when the timeout passes is left for orphan recovery.
 */
export async function stopAllLaunches(registry: LaunchRegistry, timeoutMs = 30_000): Promise<void> {
  await registry.stopAll(timeoutMs);
}
