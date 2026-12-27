import type Database from 'better-sqlite3';
import { assertStrictV2Transaction } from '../db/strict-v2-connection.js';
import { admitStrictV2Prespawn } from '../db/strict-v2-prespawn-admission.js';
import type { StrictV2Decision } from '../db/strict-v2-decisions.js';
import type { StrictV2ParentClaim } from '../db/strict-v2-parent-claim.js';
import { validateStrictV2History } from '../engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { findProcedureForProfile } from './run-setup.js';
import { readConfig } from './settings.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-experimental.js';
import {
  prepareStrictV2MockResumePreview,
  strictV2MockResumeCompatibility,
} from './strict-v2-resume-preview.js';
import { readStrictV2AdmissionBudget } from './global-budget.js';

export function checkStrictV2MockResume(db: Database.Database, rootId: string): void {
  if (readConfig(db).default_provider.value !== 'mock')
    throw new Error('Strict v2 mock resume configuration unavailable');
  const { state } = adaptVerifiedStrictV2GenerationHistory(
    db,
    rootId,
    strictV2MockResumeCompatibility,
  );
  const snapshot = state.snapshot;
  const provider = snapshot.run.provider;
  if (
    provider.provider !== 'mock' ||
    provider.model !== 'mock' ||
    provider.baseUrl !== '' ||
    provider.credentialScope !== '' ||
    strictV2Encode(provider.extraBody).json !== '{}' ||
    snapshot.pricing.inputUsdPerMillion !== 0 ||
    snapshot.pricing.outputUsdPerMillion !== 0 ||
    strictV2Encode(snapshot.run.pricing).json !== strictV2Encode(snapshot.pricing).json ||
    strictV2Encode(
      findProcedureForProfile(snapshot.run.root.procedure_id, snapshot.run.root.profile),
    ).json !== strictV2Encode(snapshot.run.procedure).json
  )
    throw new Error('Strict v2 mock resume history incompatible');
}

function checkMockCompatibility(db: Database.Database, terms: StrictV2Decision['approval']): void {
  assertStrictV2Transaction(db);
  if (readConfig(db).default_provider.value !== 'mock')
    throw new Error('Strict v2 mock resume configuration unavailable');
  const preview = prepareStrictV2MockResumePreview(db, terms.rootId);
  if (!preview.cleanBoundary || preview.previewToken !== terms.previewToken) return;
  checkStrictV2MockResume(db, terms.rootId);
}

/**
 * Prepare an offline mock resume without starting a child. A new accepted result
 * contains a one-use capability; an exact replay returns only the durable receipt.
 * This internal seam does not authorize public resume or settlement.
 */
export function admitStrictV2MockPrespawn(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  parentClaim?: StrictV2ParentClaim,
) {
  const terms = structuredClone(approval);
  return admitStrictV2Prespawn(
    db,
    terms,
    {
      compatibility: strictV2MockResumeCompatibility,
      validate: validateStrictV2History,
      generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      validateGenerations: validateStrictV2GenerationPolicy,
      precondition: (connection) => checkMockCompatibility(connection, terms),
      parentClaim,
    },
    readStrictV2AdmissionBudget,
  );
}
