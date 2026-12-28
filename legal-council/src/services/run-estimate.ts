/**
 * Estimating a simulation and creating its pending run record. Nothing here starts a run.
 */

import type Database from 'better-sqlite3';
import { getCaseById } from '../db/cases.js';
import { getDossierByCaseId } from '../db/dossier.js';
import { createRun, getRunById } from '../db/runs.js';
import { generateUuid } from '../db/utils.js';
import type { Run } from '../db/types.js';
import { estimateCost } from '../engine/cost-estimation.js';
import { deriveAxesFromDossier } from '../engine/axis-derivation.js';
import { readConfig } from './settings.js';
import { ServiceError } from './errors.js';
import { parseStoredRunJson } from './stored-json.js';
import { MAX_COST_CAP_USD, findProcedure, validateSetup, type RunSetup } from './run-setup.js';
import { assertPricedProxyModel, runOutputTokens } from './run-providers.js';
import {
  boundStrictV2Pricing,
  estimateStrictV2ProxyPricing,
  freezeStrictV2Pricing,
  freezeStrictV2ProxyPricing,
  type StrictV2PricingRequest,
} from '../engine/strict-v2-pricing.js';
import {
  STRICT_MAX_INPUT_TOKENS,
  STRICT_PROVIDER_TIMEOUT_MS,
  strictV2MaxRunDurationMs,
  strictV2PricingValidThrough,
} from '../engine/strict-v2-pricing-window.js';

/** Setup as estimated: what a run is expected to cost, and the cap suggested for it. */
interface RunEstimate {
  cost_estimate_usd: number;
  cost_per_run_usd: number;
  suggested_cap_usd: number;
  n_runs: number;
  breakdown: Array<{ role: string; cost_usd: number; turns: number }>;
  /** Model whose prices the estimate uses; null when no model is selected (rough default prices). */
  priced_model: string | null;
}

/** Smallest cap a run is created with: a zero cap would refuse the first provider call. */
const MIN_COST_CAP_USD = 0.01;

function centsUp(usd: number): number {
  return Math.ceil(Math.round(usd * 1e8) / 1e6) / 100;
}

function suggestedCap(db: Database.Database, estimate: number, callBound: number): number {
  const multiplier = parseFloat(readConfig(db).cost_cap_multiplier.value);
  const factor = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1.5;
  const rounded = Math.round(estimate * factor * 100) / 100 + centsUp(callBound);
  return Math.min(Math.max(Math.round(rounded * 100) / 100, MIN_COST_CAP_USD), MAX_COST_CAP_USD);
}

/**
 * The most one strict call of `model` can reserve before it is sent: the frozen input limit plus
 * the full output limit, at the highest rates of the pricing window. A run whose cap is below this
 * may refuse its first call. Undefined when the model cannot be priced; launch then refuses it.
 */
function strictCallBoundUsd(
  provider: string,
  model: string,
  window: { validFrom: string; validThrough: string },
): number | undefined {
  if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'litellm') return undefined;
  const request = pricingRequest(provider, model, window);
  if (provider === 'litellm') {
    const policy = freezeStrictV2ProxyPricing(request);
    const estimate = policy.ok && estimateStrictV2ProxyPricing(policy.value, window.validFrom);
    return estimate && estimate.ok ? estimate.value.costUsd : undefined;
  }
  const policy = freezeStrictV2Pricing(request);
  const bound = policy.ok && boundStrictV2Pricing(policy.value, window.validFrom);
  return bound && bound.ok ? bound.value.costUsd : undefined;
}

function pricingRequest(
  provider: string,
  model: string,
  window: { validFrom: string; validThrough: string },
): StrictV2PricingRequest {
  return {
    provider,
    model,
    ...window,
    maxInputTokens: STRICT_MAX_INPUT_TOKENS,
    maxOutputTokens: runOutputTokens(model),
    cacheMode: 'included-in-input-no-storage',
  };
}

/** Refuses a cap that cannot cover one call, which would stop the run before any work. */
export function assertCapCoversOneCall(
  capUsd: number,
  provider: string,
  model: string,
  window: { validFrom: string; validThrough: string },
): void {
  const bound = strictCallBoundUsd(provider, model, window);
  if (bound !== undefined && capUsd < bound)
    throw new ServiceError(
      'validation',
      `cost_cap_usd must be at least ${centsUp(bound).toFixed(2)} USD: one ${model} call can reserve up to that much before it is sent`,
    );
}

/** The pricing window a launch started now would freeze. */
export function strictLaunchWindow(
  provider: string,
  model: string,
  run: { nRuns: number; actorsPerTurn: number },
): { validFrom: string; validThrough: string } {
  const validFrom = new Date().toISOString().slice(0, 10);
  const validThrough = strictV2PricingValidThrough({
    provider,
    model,
    validFrom,
    maxRunDurationMs: strictV2MaxRunDurationMs({
      children: Math.max(1, run.nRuns),
      actorsPerTurn: Math.max(1, run.actorsPerTurn),
      callTimeoutMs: STRICT_PROVIDER_TIMEOUT_MS,
    }),
  });
  return { validFrom, validThrough };
}

export function requireFinalizedDossier(db: Database.Database, caseId: string) {
  const dossier = getDossierByCaseId(db, caseId);
  if (!dossier) throw new ServiceError('not_found', `Dossier not found for case ${caseId}`);
  if (!dossier.finalized) {
    throw new ServiceError(
      'precondition',
      'The dossier must be finalized before running a simulation',
    );
  }
  return dossier;
}

/** Validate a setup and estimate it, loading the procedure and dossier once. */
/** A stored setup keeps the axis text it was created with; new setups get the text limits. */
function prepareSetup(db: Database.Database, caseId: string, setup: RunSetup, stored = false) {
  const case_ = getCaseById(db, caseId);
  if (!case_) throw new ServiceError('not_found', `Case not found: ${caseId}`);
  const profile = validateSetup(setup, stored);
  const procedure = findProcedure(setup.procedureId);
  if (procedure.type !== case_.procedure_type) {
    throw new ServiceError(
      'validation',
      `Procedure "${procedure.id}" does not apply to a ${case_.procedure_type} case`,
    );
  }
  const dossier = requireFinalizedDossier(db, caseId);
  const axes = setup.axes ?? deriveAxesFromDossier(dossier);
  // Priced for the model runs will call (from settings), with the output limit runs send.
  const settings = readConfig(db);
  const provider = settings.default_provider.value;
  const model = provider === 'mock' ? 'mock' : settings.default_model.value.trim();
  assertPricedProxyModel(provider, model);
  const window = strictLaunchWindow(provider, model, {
    nRuns: setup.nRuns,
    actorsPerTurn: procedure.roles.length,
  });
  const direct = freezeStrictV2Pricing(pricingRequest(provider, model, window));
  const cost = estimateCost({
    procedure,
    profile,
    dossier,
    axes,
    n_runs: setup.nRuns,
    modelId: model || undefined,
    maxOutputTokens: runOutputTokens(model),
    frozenRates: direct.ok ? direct.value : undefined,
  });
  const callBound = strictCallBoundUsd(provider, model, window) ?? 0;
  const estimate: RunEstimate = {
    cost_estimate_usd: cost.total_cost_usd,
    cost_per_run_usd: cost.cost_per_run_usd,
    suggested_cap_usd:
      provider === 'mock' ? MIN_COST_CAP_USD : suggestedCap(db, cost.total_cost_usd, callBound),
    n_runs: setup.nRuns,
    breakdown: cost.breakdown.map((b) => ({ role: b.role, cost_usd: b.cost_usd, turns: b.turns })),
    priced_model: cost.priced_model,
  };
  return { profile, procedure, axes, estimate, provider, model, window };
}

export function estimateRun(db: Database.Database, caseId: string, setup: RunSetup): RunEstimate {
  return prepareSetup(db, caseId, setup).estimate;
}

export function estimatePendingRun(db: Database.Database, runId: string): RunEstimate {
  const run = getRunById(db, runId);
  if (!run) throw new ServiceError('not_found', `Run not found: ${runId}`);
  if (run.parent_run_id !== null || run.status !== 'pending')
    throw new ServiceError('conflict', 'Only a pending root run can be estimated');
  return prepareSetup(
    db,
    run.case_id,
    {
      procedureId: run.procedure_id,
      nRuns: run.n_runs,
      profile: parseStoredRunJson(
        runId,
        'profile',
        run.profile_json || '{}',
      ) as RunSetup['profile'],
      axes: parseStoredRunJson(runId, 'axes', run.axes_json) as RunSetup['axes'],
      capUsd: run.cost_cap_usd,
    },
    true,
  ).estimate;
}

/** Create a pending run. Also returns the estimate it was created with and the cap it stored. */
export function createRunRecord(
  db: Database.Database,
  caseId: string,
  setup: RunSetup,
): Run & { estimate: RunEstimate; cost_cap_usd: number } {
  const { profile, procedure, axes, estimate, provider, model, window } = prepareSetup(
    db,
    caseId,
    setup,
  );
  const cap = setup.capUsd ?? estimate.suggested_cap_usd;
  if (!Number.isFinite(cap) || cap <= 0) {
    throw new ServiceError('validation', 'cost_cap_usd must be a positive number');
  }
  assertCapCoversOneCall(cap, provider, model, window);

  const run = createRun(db, {
    id: `run-${generateUuid()}`,
    case_id: caseId,
    procedure_id: procedure.id,
    procedure_version: String(procedure.version),
    n_runs: setup.nRuns,
    axes_json: JSON.stringify(axes),
    pending: {
      profile_json: JSON.stringify(profile),
      cost_estimate_usd: estimate.cost_estimate_usd,
      cost_cap_usd: cap,
    },
  });
  return { ...run, estimate };
}
