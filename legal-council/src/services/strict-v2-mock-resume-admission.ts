import type Database from 'better-sqlite3';
import { admitExperimentalStrictV2 } from '../db/strict-v2-admission.js';
import type { StrictV2Decision } from '../db/strict-v2-decisions.js';
import { assertStrictV2Transaction } from '../db/strict-v2-connection.js';
import { validateStrictV2History } from '../engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { readConfig } from './settings.js';
import { matchesRetainedProcedure } from './run-setup.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-experimental.js';
import {
  prepareStrictV2MockResumePreview,
  strictV2MockResumeCompatibility,
} from './strict-v2-resume-preview.js';
import { readStrictV2AdmissionBudget } from './global-budget.js';

type ExperimentalOwner = {
  generation: number;
  processIdentity: string;
  handshakeNonceId: string;
};

function assertExperimentalOwner(expected: ExperimentalOwner): void {
  if (
    !Number.isSafeInteger(expected.generation) ||
    expected.generation < 2 ||
    typeof expected.processIdentity !== 'string' ||
    !expected.processIdentity ||
    expected.processIdentity.length > 512 ||
    typeof expected.handshakeNonceId !== 'string' ||
    !expected.handshakeNonceId ||
    expected.handshakeNonceId.length > 512
  )
    throw new Error('Invalid experimental mock resume owner');
}

/**
 * Internal accounting experiment only. Owner evidence is supplied by a trusted
 * caller and is not authenticated here. Neither a new nor a replayed accepted
 * receipt authorizes a worker, dispatch, production admission, or settlement.
 * An accepted experiment retains a reservation and has no supported lifecycle.
 */
export function admitStrictV2MockResumeExperiment(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  owner: ExperimentalOwner,
) {
  const terms = structuredClone(approval);
  const expected = structuredClone(owner);
  assertExperimentalOwner(expected);
  const result = admitExperimentalStrictV2(
    db,
    terms,
    {
      compatibility: strictV2MockResumeCompatibility,
      validate: validateStrictV2History,
      generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      validateGenerations: validateStrictV2GenerationPolicy,
      owner: {
        processIdentity: expected.processIdentity,
        handshakeNonceId: expected.handshakeNonceId,
      },
      operationId: `mock-resume:${expected.handshakeNonceId}`,
      precondition: (connection) => {
        assertStrictV2Transaction(connection);
        if (readConfig(connection).default_provider.value !== 'mock')
          throw new Error('Strict v2 mock resume configuration unavailable');
        const preview = prepareStrictV2MockResumePreview(connection, terms.rootId);
        if (!preview.cleanBoundary || preview.previewToken !== terms.previewToken) return;
        const { state } = adaptVerifiedStrictV2GenerationHistory(
          connection,
          terms.rootId,
          strictV2MockResumeCompatibility,
        );
        const snapshot = state.snapshot;
        const provider = snapshot.run.provider;
        if (
          state.attempts.at(-1)?.generation !== expected.generation - 1 ||
          provider.provider !== 'mock' ||
          provider.model !== 'mock' ||
          provider.baseUrl !== '' ||
          provider.credentialScope !== '' ||
          strictV2Encode(provider.extraBody).json !== '{}' ||
          snapshot.pricing.inputUsdPerMillion !== 0 ||
          snapshot.pricing.outputUsdPerMillion !== 0 ||
          strictV2Encode(snapshot.run.pricing).json !== strictV2Encode(snapshot.pricing).json ||
          !matchesRetainedProcedure(snapshot.run)
        )
          throw new Error('Strict v2 mock resume history incompatible');
      },
    },
    readStrictV2AdmissionBudget,
  );
  return { ...result, executionAuthorized: false as const };
}
