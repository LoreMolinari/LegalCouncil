import type Database from 'better-sqlite3';
import type { StrictV2Compatibility, StrictV2Snapshot } from '../types/strict-v2-history.js';
import type { StrictV2PreviewGenerationPricingContract } from '../types/strict-v2-replay-contract.js';
import { previewStrictV2 } from '../db/strict-v2-preview.js';
import { collectStrictV2RawHistory } from '../db/strict-v2-history.js';
import { decodeBlob } from '../db/strict-v2-adapter-decode.js';
import { proposeGenerationPricing } from '../engine/generation-pricing-proposal.js';
import { validateStrictV2History } from '../engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';
import { readStrictV2AdmissionBudget } from './global-budget.js';

export const strictV2MockResumeCompatibility = Object.freeze({
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: '',
});

/**
 * Internal replay preparation against caller-supplied compatibility. This is not
 * an eligibility decision or proof of provider identity or worker ownership.
 * A future admission must independently authenticate those inputs and repeat
 * all checks under its own write transaction.
 */
export function prepareStrictV2ResumePreview(
  db: Database.Database,
  rootId: string,
  compatibility: StrictV2Compatibility,
  pricingContract?: StrictV2PreviewGenerationPricingContract,
) {
  const preview = previewStrictV2(
    db,
    rootId,
    compatibility,
    validateStrictV2History,
    readStrictV2AdmissionBudget,
    { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
    validateStrictV2GenerationPolicy,
    pricingContract,
  );
  return {
    ...preview,
    cleanBoundary:
      preview.replayValid &&
      preview.recordedSpendUsd !== null &&
      preview.lifetimeCapUsd !== null &&
      preview.recordedSpendUsd < preview.lifetimeCapUsd,
  };
}

export function prepareStrictV2MockResumePreview(db: Database.Database, rootId: string) {
  return prepareStrictV2ResumePreview(db, rootId, strictV2MockResumeCompatibility);
}

/**
 * Diagnostic pricing commitment only. Admission must independently authenticate
 * compatibility and recompute the proposal under its own write transaction.
 */
export function prepareStrictV2GenerationPricingPreview(
  db: Database.Database,
  rootId: string,
  compatibility: StrictV2Compatibility,
  date: string,
  options?: { generationPricing?: StrictV2PreviewGenerationPricingContract },
) {
  const read = () => {
    const preview = prepareStrictV2ResumePreview(
      db,
      rootId,
      compatibility,
      options?.generationPricing,
    );
    if (!preview.cleanBoundary) return { preview, pricing: null };
    try {
      const raw = collectStrictV2RawHistory(db, rootId);
      if (raw.roots.length !== 1 || raw.roots[0].root_id !== rootId) throw new Error();
      const root = raw.roots[0];
      const generation = root.active_generation;
      if (
        typeof generation !== 'number' ||
        !Number.isSafeInteger(generation) ||
        generation < 1 ||
        !Number.isSafeInteger(generation + 1) ||
        raw.attempts.filter(
          (attempt) => attempt.root_id === rootId && attempt.generation === generation,
        ).length !== 1
      )
        throw new Error();
      const snapshot = decodeBlob(root.snapshot_bytes as Buffer, root.snapshot_sha256 as string);
      const proposal = proposeGenerationPricing(
        (snapshot as StrictV2Snapshot).run,
        rootId,
        generation + 1,
        preview.previewToken,
        date,
      );
      return { preview, pricing: proposal.ok ? proposal : null };
    } catch {
      return { preview, pricing: null };
    }
  };
  return db.inTransaction ? read() : db.transaction(read).deferred();
}
