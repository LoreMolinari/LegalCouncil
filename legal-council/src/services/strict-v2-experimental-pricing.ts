import type Database from 'better-sqlite3';
import { adaptExperimentalPersistedGenerationPricing as adaptPricing } from '../db/strict-v2-experimental-pricing-adapter.js';
import { validateGenerationPricingEvidence } from '../engine/generation-pricing-evidence.js';
import { verifyStrictV2GenerationHistory } from '../engine/strict-validator-v2-generations.js';
import type { StrictV2Compatibility } from '../types/strict-v2-history.js';
import type { StrictV2PersistedGenerationPricingContract } from '../types/strict-v2-replay-contract.js';

const contract: StrictV2PersistedGenerationPricingContract = {
  validateEvidence: (evidence, identity) =>
    validateGenerationPricingEvidence(evidence, identity).ok,
  verify: (history, binding, pricing) =>
    verifyStrictV2GenerationHistory(history, binding, {
      ...pricing,
      dates: [],
      verifyDate: () => false,
    }),
};

export function adaptExperimentalPersistedGenerationPricing(
  db: Database.Database,
  rootId: string,
  compatibility: StrictV2Compatibility,
) {
  return adaptPricing(db, rootId, compatibility, contract);
}
