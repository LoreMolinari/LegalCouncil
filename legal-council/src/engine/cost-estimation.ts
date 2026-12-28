// ─── Cost Estimation ─────────────────────────────────────────────────────────
// Estimates the token cost and USD cost of a simulation run before launch.
// Uses procedure phase/turn counts, dossier size, and model pricing.
//
// The estimate is a heuristic — actual cost may vary due to LLM output length
// and tokenization differences. The hard cap protects the user.

import {
  type ProcedureDefinition,
  type SimulationProfile,
  type Axis,
  type Dossier,
} from '../types/engine.js';
import { advanceTurn, createMachineState, isReady } from './state-machine.js';
import { calculateCallCost, createEstimatedUsage, estimateTextTokens } from './providers/cost.js';
import { findModelEntry } from './providers/models.js';
import { getActTokenBudget } from '../core/acts.js';
import { getTierForRole } from '../core/tier.js';
import { procedureForProfile } from './procedure-loader.js';
import type { StrictV2PricingPolicy } from './strict-v2-pricing.js';

type FrozenRates = Pick<StrictV2PricingPolicy, 'inputUsdPerMillion' | 'outputUsdPerMillion'>;

// ── Turn Token Budgets ──────────────────────────────────────────────────────

/**
 * Length multiplier for token estimates.
 * concise = 0.6×, standard = 1.0×, detailed = 1.5×
 */
const LENGTH_MULTIPLIERS: Record<string, number> = {
  concise: 0.6,
  standard: 1.0,
  detailed: 1.5,
};

// ── Estimation ───────────────────────────────────────────────────────────────

export interface CostEstimate {
  /** Estimated total tokens across all runs */
  total_tokens: number;
  /** Estimated input tokens */
  input_tokens: number;
  /** Estimated output tokens */
  output_tokens: number;
  /** Estimated cost per run in USD */
  cost_per_run_usd: number;
  /** Estimated total cost for N runs in USD */
  total_cost_usd: number;
  /** Default cap (1.5× total estimate) */
  recommended_cap_usd: number;
  /** Model whose prices were used; null when none was given and rough tier prices were used. */
  priced_model: string | null;
  /** Breakdown by role/tier */
  breakdown: CostBreakdown[];
}

export interface CostBreakdown {
  role: string;
  tier: number;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

/**
 * Estimate the cost of running a simulation with the given configuration.
 * Called during run configuration before the user confirms.
 */
export function estimateCost(params: {
  procedure: ProcedureDefinition;
  profile: SimulationProfile;
  dossier: Dossier;
  axes: Axis[];
  n_runs: number;
  /** Model the run will call. Without one, rough per-tier prices are used. */
  modelId?: string;
  /** Output limit per call, when the provider request sets one. */
  maxOutputTokens?: number;
  /** Use the same rates as direct settlement, even if estimated use fits a cheaper context band. */
  frozenRates?: FrozenRates;
}): CostEstimate {
  const { profile, dossier, n_runs, modelId } = params;

  const pricingDate = new Date().toISOString().slice(0, 10);
  // Every prompt carries the dossier and the axis text.
  const dossierTokens = estimateTextTokens(
    [
      dossier.facts,
      dossier.issues,
      dossier.timeline,
      ...params.axes.flatMap((axis) => [axis.label, axis.effective_value, axis.prompt_fragment]),
    ].join(' '),
  );
  const inputTextMultiplier = modelId
    ? (findModelEntry(modelId)?.tokenEstimate?.inputTextMultiplier ?? 1)
    : 1;
  const lengthMult = LENGTH_MULTIPLIERS[profile.length] ?? 1;

  const run = estimateOneRun(params, pricingDate, dossierTokens, lengthMult, inputTextMultiplier);
  const totalCostUsd = run.cost * n_runs;
  for (const entry of run.breakdown) entry.cost_usd = Math.round(entry.cost_usd * 100) / 100;
  return {
    total_tokens: (run.input + run.output) * n_runs,
    input_tokens: run.input * n_runs,
    output_tokens: run.output * n_runs,
    cost_per_run_usd: Math.round(run.cost * 100) / 100,
    total_cost_usd: Math.round(totalCostUsd * 100) / 100,
    recommended_cap_usd: Math.round(totalCostUsd * 1.5 * 100) / 100,
    priced_model: modelId ?? null,
    breakdown: run.breakdown,
  };
}

function estimateOneRun(
  params: Parameters<typeof estimateCost>[0],
  pricingDate: string,
  dossierTokens: number,
  lengthMult: number,
  inputTextMultiplier: number,
): { input: number; output: number; cost: number; breakdown: CostBreakdown[] } {
  const { profile, axes, modelId, maxOutputTokens, n_runs, frozenRates } = params;
  const procedure = procedureForProfile(params.procedure, profile);
  const totals = { input: 0, output: 0, cost: 0, breakdown: [] as CostBreakdown[] };
  const state = createMachineState(procedure, profile, axes);
  state.status = 'running';
  for (let guard = 0; isReady(state) && guard < MAX_ESTIMATED_TURNS; guard++) {
    const next = advanceTurn(state);
    if (!next) continue;
    const { turn } = next;
    const budget = getActTokenBudget(turn.act);
    const input = Math.round((dossierTokens * 0.25 + budget.input) * lengthMult);
    const output = Math.min(Math.round(budget.output * lengthMult), maxOutputTokens ?? Infinity);
    const actors = Array.isArray(turn.actor) ? turn.actor : [turn.actor];
    for (const actor of actors)
      addActorEstimate(totals, {
        actor,
        procedure,
        modelId,
        input,
        output,
        dossierTokens,
        lengthMult,
        inputTextMultiplier,
        pricingDate,
        n_runs,
        frozenRates,
      });
  }
  return totals;
}

function addActorEstimate(
  totals: { input: number; output: number; cost: number; breakdown: CostBreakdown[] },
  args: {
    actor: string;
    procedure: ProcedureDefinition;
    modelId?: string;
    input: number;
    output: number;
    dossierTokens: number;
    lengthMult: number;
    inputTextMultiplier: number;
    pricingDate: string;
    n_runs: number;
    frozenRates?: FrozenRates;
  },
): void {
  const {
    actor,
    procedure,
    modelId,
    input,
    output,
    dossierTokens,
    lengthMult,
    inputTextMultiplier,
    pricingDate,
    n_runs,
    frozenRates,
  } = args;
  const tier = getTierForActor(actor, procedure);
  const textInput = Math.round(dossierTokens * 0.25 * lengthMult);
  const usage = createEstimatedUsage(textInput, input - textInput, output, inputTextMultiplier);
  const billedInput = modelId ? usage.inputTokens : input;
  const cost = frozenRates
    ? (billedInput * frozenRates.inputUsdPerMillion + output * frozenRates.outputUsdPerMillion) /
      1_000_000
    : modelId
      ? calculateCallCost({ modelId, usage, pricingDate }).totalCost
      : (input * TIER_PRICES[tier].inputPerMillion + output * TIER_PRICES[tier].outputPerMillion) /
        1_000_000;
  totals.input += billedInput;
  totals.output += output;
  totals.cost += cost;
  let entry = totals.breakdown.find((item) => item.role === actor && item.tier === tier);
  if (!entry) {
    entry = { role: actor, tier, turns: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 };
    totals.breakdown.push(entry);
  }
  entry.turns += n_runs;
  entry.input_tokens += billedInput * n_runs;
  entry.output_tokens += output * n_runs;
  entry.cost_usd += cost * n_runs;
}

/** Same bound as the run's safety net (MAX_TURNS_PER_RUN), so a procedure that never ends cannot hang the estimate. */
const MAX_ESTIMATED_TURNS = 5000;

// ── Helpers ──────────────────────────────────────────────────────────────────

function getTierForActor(actor: string, _procedure: ProcedureDefinition): number {
  return getTierForRole(actor);
}

/**
 * Rough prices used only when no model is selected.
 * These are back-of-the-envelope estimates — not derived from any catalogue model —
 * so the resulting cost estimate should be treated as an approximate order-of-magnitude.
 * When a model is selected the estimator uses real catalogue prices instead.
 */
const TIER_PRICES: Record<number, { inputPerMillion: number; outputPerMillion: number }> = {
  1: { inputPerMillion: 15.0, outputPerMillion: 75.0 },
  2: { inputPerMillion: 3.0, outputPerMillion: 15.0 },
};
