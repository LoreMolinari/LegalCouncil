import type Database from 'better-sqlite3';
import { admitExperimentalStrictV2 } from '../db/strict-v2-admission.js';
import type { StrictV2Decision } from '../db/strict-v2-decisions.js';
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
import { acquireStrictV2OwnedHandoff } from './strict-v2-owned-handoff.js';
import { runStrictV2OwnedMockLifecycle } from './strict-v2-owned-mock-lifecycle.js';
import { ServiceError } from './errors.js';
import { readStrictV2AdmissionBudget } from './global-budget.js';

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: '',
};

function checkMockResume(db: Database.Database, rootId: string, generation: number): void {
  if (!process.connected || readConfig(db).default_provider.value !== 'mock')
    throw new Error('Strict v2 mock resume configuration unavailable');
  const { state } = adaptVerifiedStrictV2GenerationHistory(db, rootId, compatibility);
  const snapshot = state.snapshot;
  const provider = snapshot.run.provider;
  if (
    state.attempts.at(-1)?.generation !== generation - 1 ||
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
}

function resumeReservation(
  db: Database.Database,
  terms: StrictV2Decision['approval'],
  generation: number,
  handoff: Awaited<ReturnType<typeof acquireStrictV2OwnedHandoff>>,
  startupIntentNonce?: string,
) {
  const { pid, processIdentity, handshakeId } = handoff.evidence;
  const owner = Object.freeze({ pid, processIdentity, handshakeId });
  let attempted = false;
  return {
    rootId: terms.rootId,
    generation,
    owner,
    handoff,
    reserve() {
      if (attempted) throw new Error('Strict v2 reservation already attempted');
      attempted = true;
      handoff.assertHeld();
      const admission = admitExperimentalStrictV2(
        db,
        terms,
        {
          startupIntentNonce,
          compatibility,
          validate: validateStrictV2History,
          generations: {
            replay: replayStrictV2Generations,
            verify: verifyStrictV2GenerationHistory,
          },
          validateGenerations: validateStrictV2GenerationPolicy,
          owner: { processIdentity: owner.processIdentity, handshakeNonceId: owner.handshakeId },
          operationId: `mock-resume:${owner.handshakeId}`,
          precondition: (connection) => {
            handoff.assertHeld();
            checkMockResume(connection, terms.rootId, generation);
          },
        },
        readStrictV2AdmissionBudget,
      );
      if (
        !admission.replayed &&
        admission.receipt.decision === 'rejected' &&
        admission.receipt.code === 'budget_exceeded'
      )
        throw new ServiceError(
          'budget_exceeded',
          'Strict v2 mock resume exceeds the global budget',
        );
      if (
        admission.replayed ||
        admission.receipt.decision !== 'accepted' ||
        admission.receipt.generation !== generation
      )
        throw new Error('Strict v2 mock resume did not create the intended generation');
      handoff.assertHeld();
    },
  };
}

/**
 * Experimental offline handoff only. The owned IPC claim remains held through
 * admission, dispatch, and drain; it does not authorize production settlement.
 */
export async function runStrictV2HandshakenMockResumeChild(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  generation: number,
  timeoutMs = 5000,
  signal: AbortSignal = new AbortController().signal,
  start: Promise<void> = Promise.resolve(),
  acknowledge: (
    evidence: Awaited<ReturnType<typeof acquireStrictV2OwnedHandoff>>['evidence'],
    result: 'accepted' | 'budget_exceeded',
  ) => Promise<void> = async () => {},
  startupIntentNonce?: string,
) {
  const terms = structuredClone(approval);
  if (!Number.isSafeInteger(generation) || generation < 2)
    throw new Error('Invalid mock resume generation');
  const handoff = await acquireStrictV2OwnedHandoff(
    db,
    { rootId: terms.rootId, generation },
    timeoutMs,
  );
  await start;
  handoff.assertHeld();
  if (signal.aborted) {
    handoff.releaseAfterDrain();
    return { status: 'stopped' as const };
  }
  return runStrictV2OwnedMockLifecycle(
    db,
    resumeReservation(db, terms, generation, handoff, startupIntentNonce),
    signal,
    () => acknowledge(handoff.evidence, 'accepted'),
  ).catch(async (error: unknown) => {
    if (error instanceof ServiceError && error.code === 'budget_exceeded') {
      handoff.assertHeld();
      await acknowledge(handoff.evidence, 'budget_exceeded');
      throw error;
    }
    if (
      error instanceof Error &&
      error.message === 'Strict v2 mock resume did not create the intended generation'
    )
      return { status: 'undrained' as const, reason: error.message };
    throw error;
  });
}
