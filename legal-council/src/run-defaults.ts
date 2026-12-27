/**
 * Run defaults — single source of truth for the runtime configuration that
 * the CLI flag defaults, API route, setup layer, and cost estimator depend on.
 *
 * CLI flag defaults (e.g. `--n-runs 3`) are a contract with the user and must
 * remain as literal defaults in the command definitions; they are NOT duplicated
 * here. This module owns the *runtime* defaults: what the services use when the
 * caller does not supply a value.
 */

// ─── Run count ────────────────────────────────────────────────────────────────

/** Default number of parallel runs when the caller does not specify one. */
export const DEFAULT_RUN_COUNT = 3;

/** Upper bound on parallel runs per simulation. */
export const MAX_RUNS_PER_SIMULATION = 10;

// ─── Concurrency ──────────────────────────────────────────────────────────────

/** Default max concurrency for the orchestrator. */
export const DEFAULT_MAX_CONCURRENCY = 3;

// ─── Cost cap ─────────────────────────────────────────────────────────────────

/** Hard upper bound for a single launch cap, in USD. */
export const MAX_COST_CAP_USD = 10_000;

// ─── Output budget ────────────────────────────────────────────────────────────

/**
 * Default output limit for a run's provider calls.
 * A catalogue entry's runRequest.maxTokens overrides it.
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

// ─── Simulation profile ───────────────────────────────────────────────────────

import type { SimulationProfile } from './types/engine.js';

export const DEFAULT_PROFILE: SimulationProfile = {
  fidelity: 'full',
  medium: 'both',
  judge_role: 'referee',
  evidence_contest: false,
  length: 'standard',
};
