import type Database from 'better-sqlite3';
import { canonicalJson } from '../db/strict-v2-canonical.js';
import { assertAdmissionSchema } from '../db/strict-v2-admission-schema.js';
import { strictV2ExecutionGuardKey } from '../db/strict-v2-execution-claim.js';
import { findStrictV2Decision, type StrictV2Decision } from '../db/strict-v2-decisions.js';
import { closeStrictV2Reconciliation } from '../db/strict-v2-reconciliation-barrier.js';
import { cancelStrictV2StartupIntent } from '../db/strict-v2-startup-intent.js';
import { getRunById } from '../db/runs.js';
import type { ResumeApproval } from '../types/run-resume.js';
import { ServiceError } from './errors.js';
import type { LaunchRegistry } from './launch-registry.js';
import { encodeStrictApprovalTerms } from '../db/strict-approval-terms.js';
import { readConfig } from './settings.js';
import { matchesRetainedProcedure } from './run-setup.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-experimental.js';
import {
  prepareStrictV2MockResumePreview,
  strictV2MockResumeCompatibility,
} from './strict-v2-resume-preview.js';
import { superviseStrictV2MockResume } from './strict-v2-supervisor.js';
import {
  claimDurableStrictV2PendingResume,
  inspectStrictV2PendingResume,
  releaseRefusedStrictV2PendingResume,
  releaseStrictV2PendingResume,
} from './strict-v2-resume-pending.js';

type Worker = ReturnType<typeof superviseStrictV2MockResume>;

type MockResumePreview = {
  eligible: boolean;
  reason: string | null;
  recordedSpendUsd: number | null;
  lifetimeCapUsd: number | null;
  remainingUsd: number | null;
  previewToken: string | null;
  generation: number | null;
};

/** Diagnostic only: eligibility is limited to the experimental offline mock path. */
export function previewExperimentalMockResume(
  db: Database.Database,
  rootId: string,
): MockResumePreview {
  const read = (): MockResumePreview => {
    const run = getRunById(db, rootId);
    if (!run) throw new ServiceError('not_found', `Run not found: ${rootId}`);
    const unavailable: MockResumePreview = {
      eligible: false,
      reason: 'Experimental mock resume requires a verified clean boundary',
      recordedSpendUsd: null,
      lifetimeCapUsd: null,
      remainingUsd: null,
      previewToken: null,
      generation: null,
    };
    if (run.parent_run_id !== null || readConfig(db).default_provider.value !== 'mock')
      return unavailable;
    try {
      const preview = prepareStrictV2MockResumePreview(db, rootId);
      if (!preview.cleanBoundary) return unavailable;
      const { state } = adaptVerifiedStrictV2GenerationHistory(
        db,
        rootId,
        strictV2MockResumeCompatibility,
      );
      const provider = state.snapshot.run.provider;
      const generation = (state.attempts.at(-1)?.generation ?? 0) + 1;
      if (
        provider.provider !== 'mock' ||
        provider.model !== 'mock' ||
        provider.baseUrl !== '' ||
        provider.credentialScope !== '' ||
        canonicalJson(provider.extraBody) !== '{}' ||
        state.snapshot.pricing.inputUsdPerMillion !== 0 ||
        state.snapshot.pricing.outputUsdPerMillion !== 0 ||
        canonicalJson(state.snapshot.run.pricing) !== canonicalJson(state.snapshot.pricing) ||
        !matchesRetainedProcedure(state.snapshot.run) ||
        !Number.isSafeInteger(generation) ||
        generation < 2
      )
        return unavailable;
      return {
        eligible: true,
        reason: null,
        recordedSpendUsd: preview.recordedSpendUsd,
        lifetimeCapUsd: preview.lifetimeCapUsd,
        remainingUsd: preview.remainingUsd,
        previewToken: preview.previewToken,
        generation,
      };
    } catch {
      return unavailable;
    }
  };
  return db.inTransaction ? read() : db.transaction(read).deferred();
}

/** Close an unknown local request without treating its receipt as execution authority. */
export function closeExperimentalMockResumeRequest(
  db: Database.Database,
  rootId: string,
  approval: ResumeApproval,
) {
  const terms = termsFor(rootId, approval);
  const key = strictV2ExecutionGuardKey(db, rootId);
  const result = closeStrictV2Reconciliation(db, terms);
  if (result.status === 'recorded' && result.receipt.decision === 'rejected')
    releaseRefusedStrictV2PendingResume(key, terms);
  return result;
}

function termsFor(rootId: string, approval: ResumeApproval): StrictV2Decision['approval'] {
  try {
    encodeStrictApprovalTerms(rootId, approval);
  } catch (error) {
    throw new ServiceError('validation', 'Invalid resume approval terms', { cause: error });
  }
  if ([rootId, approval.requestId, approval.previewToken].some((value) => value.length > 512))
    throw new ServiceError('validation', 'Invalid resume approval identity');
  return { version: 2, rootId, ...approval };
}

function priorDecision(
  db: Database.Database,
  terms: StrictV2Decision['approval'],
): StrictV2Decision | null {
  const read = () => {
    assertAdmissionSchema(db);
    const prior = findStrictV2Decision(db, terms.rootId, terms.requestId);
    if (prior && canonicalJson(prior.approval) !== canonicalJson(terms))
      throw new ServiceError('conflict', 'Resume request ID already has different approval terms');
    return prior;
  };
  return db.inTransaction ? read() : db.transaction(read).deferred();
}

/**
 * Start only the existing handshaken offline experiment. Existing decisions are returned as
 * unverified evidence, never as execution authority. Unknown startup must be reconciled using
 * the same request and payload; it is not evidence that admission failed.
 */
export async function startExperimentalMockResume(
  db: Database.Database,
  rootId: string,
  approval: ResumeApproval,
  registry: LaunchRegistry,
  options?: { settleAfterCleanExit: true },
): Promise<
  | { status: 'existing_unverified'; decision: StrictV2Decision }
  | { status: 'started'; generation: number; done: Worker['done']; stop: Worker['stop'] }
  | { status: 'outcome_unknown'; done: Worker['done']; stop: Worker['stop'] }
> {
  const terms = termsFor(rootId, approval);
  if (db.inTransaction)
    throw new ServiceError('precondition', 'Resume cannot start inside a transaction');
  const pendingKey = strictV2ExecutionGuardKey(db, rootId);
  const unresolved = inspectStrictV2PendingResume(pendingKey, terms);
  const prior = priorDecision(db, terms);
  if (prior) return { status: 'existing_unverified', decision: prior };
  if (unresolved)
    throw new ServiceError(
      'conflict',
      'Experimental resume outcome is unknown; retain the original request and approval',
    );
  const preview = previewExperimentalMockResume(db, rootId);
  if (
    !preview.eligible ||
    preview.generation === null ||
    preview.previewToken !== approval.previewToken ||
    preview.lifetimeCapUsd !== approval.approvedCapUsd
  )
    throw new ServiceError('conflict', 'Experimental mock resume preview is stale or ineligible');
  const intent = claimDurableStrictV2PendingResume(db, pendingKey, terms);
  let worker: Worker;
  try {
    worker = superviseStrictV2MockResume(registry, db, terms, preview.generation, options, intent);
  } catch (error) {
    cancelStrictV2StartupIntent(db, terms, intent);
    releaseStrictV2PendingResume(pendingKey, terms);
    throw error;
  }
  const startup = await worker.startup;
  if (startup.status === 'accepted') {
    releaseStrictV2PendingResume(pendingKey, terms);
    return {
      status: 'started',
      generation: preview.generation,
      done: worker.done,
      stop: worker.stop,
    };
  }
  if (startup.status === 'rejected') {
    releaseStrictV2PendingResume(pendingKey, terms);
    await worker.done;
    throw new ServiceError('budget_exceeded', 'Experimental mock resume exceeds the global budget');
  }
  return { status: 'outcome_unknown', done: worker.done, stop: worker.stop };
}
