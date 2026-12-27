import type Database from 'better-sqlite3';
import {
  readStrictV2RecoveryCredentialScope,
  recoverExperimentalPricedStrictV2UnboundPrespawn,
  recoverStrictV2UnboundPrespawn,
} from '../db/strict-v2-prespawn-recovery.js';
import { validateGenerationPricingEvidence } from '../engine/generation-pricing-evidence.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';

export function recoverStrictV2UnboundAdmission(db: Database.Database, rootId: string): number {
  return recoverStrictV2UnboundPrespawn(db, rootId, {
    replay: replayStrictV2Generations,
    verify: verifyStrictV2GenerationHistory,
  });
}

export function recoverExperimentalPricedStrictV2UnboundAdmission(
  db: Database.Database,
  rootId: string,
): number {
  const credentialScope = readStrictV2RecoveryCredentialScope(db, rootId);
  return recoverExperimentalPricedStrictV2UnboundPrespawn(db, rootId, {
    compatibility: {
      engineRevision: 'strict-worker-v1',
      pricingVersion: 'token-v1',
      credentialScope,
    },
    pricing: {
      validateEvidence: (evidence, identity) =>
        validateGenerationPricingEvidence(evidence, identity).ok,
      verify: (history, binding, pricing) =>
        verifyStrictV2GenerationHistory(history, binding, {
          ...pricing,
          dates: [],
          verifyDate: () => false,
        }),
    },
  });
}
