import type Database from 'better-sqlite3';
import { createStrictV2WorkerReadStore, createStrictV2WorkerStore } from '../db/strict-v2-store.js';
import { verifyStrictV2InFlight } from '../db/strict-v2-store-inflight.js';
import type { AdapterOpts } from '../db/strict-v2-worker-context.js';
import { validateGenerationPricingEvidence } from '../engine/generation-pricing-evidence.js';
import {
  initialStrictV2Replay,
  validateStrictV2ActiveHistory,
} from '../engine/strict-validator-v2.js';
import { replayStrictV2Event } from '../engine/strict-validator-v2-replay.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';
import type { StrictV2Compatibility } from '../types/strict-v2-history.js';
import type { StrictV2ReplayContract } from '../types/strict-v2-replay-contract.js';
import type { StrictWorkerIdentity } from '../types/strict-worker-contract.js';

const replay: StrictV2ReplayContract = {
  initial: initialStrictV2Replay,
  replay: replayStrictV2Event,
  validate: validateStrictV2ActiveHistory,
  generations: {
    replay: replayStrictV2Generations,
    verify: verifyStrictV2GenerationHistory,
  },
  validateGenerations: validateStrictV2GenerationPolicy,
  generationPricing: {
    validateEvidence: (evidence, identity) =>
      validateGenerationPricingEvidence(evidence, identity).ok,
    verify: (history, compatibility, pricing) =>
      verifyStrictV2GenerationHistory(history, compatibility, {
        ...pricing,
        dates: [],
        verifyDate: () => false,
      }),
    validate: (history, compatibility, context, pricing) =>
      validateStrictV2GenerationPolicy(history, compatibility, context, {
        ...pricing,
        dates: [],
        verifyDate: () => false,
      }),
  },
};

/** Experimental worker reads only; this does not authorize admission or resume. */
export function createExperimentalGenerationPricedWorkerReadStore(
  db: Database.Database,
  compatibility: StrictV2Compatibility,
) {
  return createStrictV2WorkerReadStore(db, compatibility, replay);
}

/** Experimental worker mutations remain subject to the store's ownership and lease checks. */
export function createExperimentalGenerationPricedWorkerStore(
  options: AdapterOpts,
  compatibility: StrictV2Compatibility,
  owner: StrictWorkerIdentity,
) {
  return createStrictV2WorkerStore(options, compatibility, owner, replay);
}

/** Verify an existing dispatch inside a transaction; this does not authorize retry. */
export function verifyExperimentalGenerationPricedInFlight(
  db: Database.Database,
  rootId: string,
  compatibility: StrictV2Compatibility,
  callId: string,
): void {
  verifyStrictV2InFlight(db, rootId, compatibility, callId, replay);
}
