import type Database from 'better-sqlite3';
import { ServiceError } from './errors.js';
import { legacyPreviewResume } from './resume-service.js';

export {
  previewExperimentalMockResume,
  startExperimentalMockResume,
} from './strict-v2-resume-integration.js';

const UNSAFE_RESUME =
  'Resume is unavailable: production admission and crash-safe settlement authority are not implemented';

/** Fail closed until production admission and crash-safe settlement are implemented. */
export function refuseResume(): never {
  throw new ServiceError('conflict', UNSAFE_RESUME);
}

/**
 * Read-only preview. Delegates to the resume service for strict-v2 runs
 * and falls back to legacy preview for non-strict runs.
 *
 * Returns a shape compatible with the GUI's ResumePreview type.
 */
export function previewResume(db: Database.Database, runId: string) {
  // Multiple reads must describe one SQLite snapshot, without taking a write lock.
  return db
    .transaction(() => {
      const preview = legacyPreviewResume(db, runId);
      return {
        eligible: preview.eligible,
        reason: preview.reason,
        recorded_spend_usd: preview.recordedSpendUsd,
        proposed_cap_usd: preview.lifetimeCapUsd,
        remaining_usd: preview.remainingUsd,
        provider: preview.provider,
        model: preview.model,
        uncertain_charges: preview.uncertainCharges,
        input_compatible: preview.eligible && !preview.uncertainCharges,
        remaining_cost_estimate_usd: null,
        preview_token: preview.previewToken,
      };
    })
    .deferred();
}
