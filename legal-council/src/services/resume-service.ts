/**
 * Resume service: internal diagnostic and experimental bridge from raw SQLite BLOB history
 * to typed validation. Not exposed through the public API or CLI.
 *
 * The diagnostic adapter verifies a restricted subset of persisted evidence
 * before mapping it to typed history. It is not admission authority.
 *
 * The DB layer lives in src/db/strict-v2-adapter.ts.
 */

import type Database from 'better-sqlite3';
import type { ResumePreview, ResumeApproval } from '../types/run-resume.js';
import type { StrictV2History } from '../types/strict-v2-history.js';
import { adaptVerifiedStrictV2History } from '../db/strict-v2-adapter-validated.js';
import { collectStrictV2RawHistory } from '../db/strict-v2-history.js';
import { getRunById, listChildRuns } from '../db/runs.js';
import { ServiceError } from './errors.js';
import { encodeStrictApprovalTerms } from '../db/strict-approval-terms.js';
import { sumCostEventsForRun } from '../db/cost-events.js';
import { assertAdmissionSchema } from '../db/strict-v2-admission-schema.js';
import { strictV2Write } from '../db/strict-v2-connection.js';
import { findExactStrictV2Decision, findStrictV2Decision } from '../db/strict-v2-decisions.js';
import type { StrictV2Decision } from '../db/strict-v2-decisions.js';
import {
  assertStrictV2RefusalProvenance,
  assertStrictV2RefusalSchema,
  recordStrictV2ProvenancedRefusal,
} from '../db/strict-v2-refusal-provenance.js';
import {
  lookupStrictV2AtomicDecision,
  reconcileStrictV2AtomicDecision,
} from '../db/strict-v2-accepted-receipt.js';

export {
  previewExperimentalMockResume,
  startExperimentalMockResume,
} from './strict-v2-resume-integration.js';

// ─── Activation gates (all closed until integration is proven) ──────────────

/**
 * When false, strict resume is disabled. The adapter and validator still
 * work — the gate prevents admission from executing.
 *
 * Prerequisites:
 *  - Schema v10 strict tables are present and checksummed.
 *  - The fenced worker lease (pid-bound, same-call idempotency) is implemented.
 *  - Durable snapshots + versioned checkpoints are in place.
 */
export const STRICT_RESUME_WORKER_FENCE = false;

// ─── 1. Load strict history: raw BLOB → typed StrictV2History ────────────────

/**
 * Read one SQLite snapshot and verify the supported subset of strict-v2
 * evidence before constructing a diagnostic `StrictV2History`. This is
 * not a complete history validator or authorization to resume.
 *
 * Returns null when no strict-v2 records exist for this root (legacy run).
 * Throws on corruption (bad checksums, missing BLOBs, unparseable events).
 */
export function loadStrictHistory(db: Database.Database, rootId: string): StrictV2History | null {
  if (typeof rootId !== 'string' || rootId.length === 0) {
    throw new ServiceError('validation', 'Invalid root ID for strict history');
  }

  const read = (): StrictV2History | null => {
    if (!getRunById(db, rootId)) throw new ServiceError('not_found', `Run not found: ${rootId}`);
    try {
      const raw = collectStrictV2RawHistory(db, rootId);
      if (!raw.roots.length) {
        if (
          raw.attempts.length ||
          raw.checkpoints.length ||
          raw.journal.length ||
          raw.operations.length ||
          raw.calls.length ||
          raw.decisions.length
        )
          throw new Error('Strict v2 evidence exists without a root');
        return null;
      }
      return adaptVerifiedStrictV2History(db, rootId);
    } catch (err) {
      throw new ServiceError(
        'validation',
        `Strict v2 history is incomplete or corrupted: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
  return db.inTransaction ? read() : db.transaction(read).deferred();
}

// ─── 2. Build approval terms ─────────────────────────────────────────────────

/**
 * Build canonical approval terms from a `ResumeApproval` payload.
 * Encodes with canonical JSON and SHA-256 for exact semantic replay.
 */
function buildResumeApproval(
  rootId: string,
  approval: ResumeApproval,
): { json: string; sha256: string } {
  try {
    return encodeStrictApprovalTerms(rootId, approval);
  } catch (err) {
    throw new ServiceError(
      'validation',
      `Invalid approval terms: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

type ResumeRefusal = {
  approval: ResumeApproval;
  code: string;
  decidedAt: string;
};

function refusalFromDecision(decision: StrictV2Decision): ResumeRefusal {
  if (decision.decision !== 'rejected' || decision.code !== 'admission_unavailable')
    throw new Error('Resume decision lacks production refusal provenance');
  const terms = decision.approval;
  const approval: ResumeApproval = {
    requestId: terms.requestId,
    previewToken: terms.previewToken,
    approvedCapUsd: terms.approvedCapUsd,
    confirmCost: terms.confirmCost,
    acknowledgeUncertainCharges: terms.acknowledgeUncertainCharges,
  };
  buildResumeApproval(terms.rootId, approval);
  return { approval, code: decision.code, decidedAt: decision.decidedAt };
}

/** Persist only an unconditional refusal; this cannot reserve or start a worker. */
export function recordResumeRefusal(
  db: Database.Database,
  rootId: string,
  approval: ResumeApproval,
): { replayed: boolean; refusal: ResumeRefusal } {
  buildResumeApproval(rootId, approval);
  if ([rootId, approval.requestId, approval.previewToken].some((value) => value.length > 512))
    throw new ServiceError('validation', 'Invalid resume approval identity');
  try {
    return strictV2Write(db, () => {
      assertAdmissionSchema(db);
      assertStrictV2RefusalSchema(db);
      const terms: StrictV2Decision['approval'] = { version: 2, rootId, ...approval };
      const prior = findExactStrictV2Decision(db, terms);
      if (prior) {
        assertStrictV2RefusalProvenance(db, prior);
        return { replayed: true, refusal: refusalFromDecision(prior) };
      }
      const decision = recordStrictV2ProvenancedRefusal(db, {
        approval: terms,
        decision: 'rejected',
        code: 'admission_unavailable',
        generation: null,
        decidedAt: new Date().toISOString(),
      });
      const refusal = refusalFromDecision(decision);
      return { replayed: false, refusal };
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'Strict v2 approval conflict') {
      const prior = lookupResumeRefusal(db, rootId, approval.requestId);
      if (prior)
        throw new ServiceError(
          'conflict',
          'Resume request ID already has different approval terms',
        );
    }
    throw error;
  }
}

/** Missing evidence is unknown; unverified acceptance and other prototype rows are unavailable. */
export function lookupResumeRefusal(
  db: Database.Database,
  rootId: string,
  requestId: string,
): ResumeRefusal | null {
  if (db.inTransaction) throw new Error('Resume refusal lookup cannot nest in a transaction');
  return db
    .transaction(() => {
      assertStrictV2RefusalSchema(db);
      assertAdmissionSchema(db);
      const receipt = findStrictV2Decision(db, rootId, requestId);
      if (!receipt) return null;
      assertStrictV2RefusalProvenance(db, receipt);
      return refusalFromDecision(receipt);
    })
    .deferred();
}

// ─── 4. Admission receipt lookup ─────────────────────────────────────────────

/** Lookup does not authorize a worker, and missing evidence may still commit. */
export function getAdmissionRecord(
  db: Database.Database,
  rootId: string,
  requestId: string,
): ReturnType<typeof lookupStrictV2AtomicDecision> {
  return lookupStrictV2AtomicDecision(db, rootId, requestId);
}

/** Reconcile a journaled approval without admitting or starting a worker. */
export function reconcileResumeAdmission(
  db: Database.Database,
  rootId: string,
  approval: ResumeApproval,
): ReturnType<typeof reconcileStrictV2AtomicDecision> {
  buildResumeApproval(rootId, approval);
  return reconcileStrictV2AtomicDecision(db, { version: 2, rootId, ...approval });
}

// ─── 5. Compute resume preview ───────────────────────────────────────────────

/**
 * Compute a resume preview for a run.
 *
 * For legacy runs (no strict v2 records): returns a preview with
 * eligible=false, explaining that durable snapshots and checkpoints
 * are not supported.
 *
 * Strict v2 records are not yet authoritative; every preview remains ineligible.
 *
 * The preview is read-only — it does not authorize a resume.
 */
export function computeResumePreview(db: Database.Database, rootId: string): ResumePreview {
  const run = getRunById(db, rootId);
  if (!run) {
    throw new ServiceError('not_found', `Run not found: ${rootId}`);
  }

  const children = listChildRuns(db, rootId);
  const childSpend = children.reduce((sum, c) => sum + sumCostEventsForRun(db, c.id), 0);
  const totalSpend = sumCostEventsForRun(db, rootId) + childSpend;
  const remaining = Math.max(0, run.cost_cap_usd - totalSpend);

  // Only root runs can be resumed.
  if (run.parent_run_id !== null) {
    return {
      runId: rootId,
      eligible: false,
      reason: 'Only root runs can be resumed',
      recordedSpendUsd: totalSpend,
      lifetimeCapUsd: run.cost_cap_usd,
      remainingUsd: remaining,
      provider: null,
      model: null,
      uncertainCharges: true,
      previewToken: null,
    };
  }

  // Only errored runs can be resumed.
  if (run.status !== 'errored') {
    return {
      runId: rootId,
      eligible: false,
      reason: `Only errored root runs can be resumed (current: ${run.status})`,
      recordedSpendUsd: totalSpend,
      lifetimeCapUsd: run.cost_cap_usd,
      remainingUsd: remaining,
      provider: null,
      model: null,
      uncertainCharges: true,
      previewToken: null,
    };
  }

  // No diagnostic history validator can authorize a production resume.
  return {
    runId: rootId,
    eligible: false,
    reason:
      'Strict resume is unavailable: production admission and crash-safe settlement authority are not implemented',
    recordedSpendUsd: totalSpend,
    lifetimeCapUsd: run.cost_cap_usd,
    remainingUsd: remaining,
    provider: null,
    model: null,
    uncertainCharges: true,
    previewToken: null,
  };
}

// ─── Legacy bridge: keep the old API surface for compatibility ───────────────

/**
 * Legacy preview function (for the old run-resume.ts path).
 * Returns the same shape but delegates to the new service.
 */
export function legacyPreviewResume(db: Database.Database, runId: string): ResumePreview {
  return computeResumePreview(db, runId);
}
