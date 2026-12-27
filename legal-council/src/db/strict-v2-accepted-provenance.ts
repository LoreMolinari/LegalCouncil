import type Database from 'better-sqlite3';
import type {
  StrictV2AcceptedEvidence,
  StrictV2AcceptedProvenanceLookup,
} from '../types/strict-v2-accepted-provenance.js';
import type { StrictV2AcceptedPricingContract } from '../types/strict-v2-replay-contract.js';
import { assertAdmissionSchema } from './strict-v2-admission-schema.js';
import { checkExperimentalStrictV2GenerationEvidence } from './strict-v2-adapter-evidence.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing-adapter.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';
import { canonicalJson } from './strict-v2-canonical.js';
import { findStrictV2Decision } from './strict-v2-decisions.js';
import { validateGenerationPricingHistory } from './generation-pricing-history.js';
import { collectStrictV2RawHistoryWithPricing } from './strict-v2-history.js';
import { STRICT_V2_SCHEMA_SQL } from './strict-v2-schema.js';
import { strictSchemaTables } from './strict-isolation-schema.js';

type Approval = NonNullable<ReturnType<typeof findStrictV2Decision>>['approval'];

type AcceptedReconciliation =
  | { status: 'pending_or_unknown'; admissionAllowed: false }
  | { status: 'unverified_mismatch'; admissionAllowed: false }
  | { status: 'rejected_unverified'; admissionAllowed: false }
  | StrictV2AcceptedEvidence;

const evidenceTables = [
  ...strictSchemaTables(STRICT_V2_SCHEMA_SQL).map(({ name }) => name),
  'runs',
  'cost_events',
  'transcripts',
  'run_outcomes',
];

export function assertStrictV2AcceptedEvidenceSchema(db: Database.Database): void {
  assertAdmissionSchema(db);
  const shadow = db
    .prepare(
      `SELECT 1 FROM temp.sqlite_master
       WHERE type IN ('table', 'view') AND name COLLATE NOCASE IN
         (SELECT value FROM json_each(?)) LIMIT 1`,
    )
    .get(JSON.stringify(evidenceTables));
  if (shadow) throw new Error('Strict v2 provenance evidence is shadowed by temporary schema');
}

function inspectAccepted(
  db: Database.Database,
  rootId: string,
  requestId: string,
  contract?: StrictV2AcceptedPricingContract,
): StrictV2AcceptedEvidence {
  const receipt = findStrictV2Decision(db, rootId, requestId);
  if (!receipt || receipt.decision !== 'accepted' || receipt.generation === null)
    throw new Error('Strict v2 accepted evidence unavailable');
  const collected = collectStrictV2RawHistoryWithPricing(db, rootId);
  if (contract === undefined) {
    validateGenerationPricingHistory(collected, rootId, [], () => false);
    checkExperimentalStrictV2GenerationEvidence(collected.history, rootId);
  } else {
    if (!contract || !contract.compatibility || !contract.pricing)
      throw new Error('Generation pricing verification unavailable');
    adaptExperimentalPersistedGenerationPricing(
      db,
      rootId,
      contract.compatibility,
      contract.pricing,
    );
  }
  const raw = collected.history;
  const attempt = raw.attempts.find((row) => row.generation === receipt.generation);
  if (!attempt || attempt.started_at !== receipt.decidedAt)
    throw new Error('Inconsistent strict v2 accepted attempt');
  return { status: 'consistent_unverified', admissionAllowed: false, receipt };
}

export function inspectStrictV2AcceptedEvidenceInSnapshot(
  db: Database.Database,
  rootId: string,
  requestId: string,
  contract?: StrictV2AcceptedPricingContract,
): StrictV2AcceptedEvidence {
  if (!db.inTransaction) throw new Error('Strict v2 accepted evidence requires a transaction');
  assertStrictV2AcceptedEvidenceSchema(db);
  return inspectAccepted(db, rootId, requestId, contract);
}

/**
 * Check persisted evidence under the caller's strict immediate transaction.
 * Consistency is not proof of historical atomicity, authenticated approval,
 * budget reservation, owner identity, or permission to execute.
 */
export function inspectStrictV2AcceptedEvidence(
  db: Database.Database,
  rootId: string,
  requestId: string,
  contract?: StrictV2AcceptedPricingContract,
): StrictV2AcceptedEvidence {
  assertStrictV2Transaction(db);
  assertStrictV2AcceptedEvidenceSchema(db);
  return inspectAccepted(db, rootId, requestId, contract);
}

/**
 * Reconcile exact approval terms and accepted evidence in one read snapshot.
 * A consistent receipt is diagnostic only: it does not prove who authorized
 * admission, historical atomicity, reservation, or current worker ownership.
 * A missing row may still be in flight in another process.
 */
export function reconcileStrictV2AcceptedEvidence(
  db: Database.Database,
  approval: Approval,
  contract?: StrictV2AcceptedPricingContract,
): AcceptedReconciliation {
  if (db.inTransaction)
    throw new Error('Strict v2 accepted reconciliation cannot nest in a transaction');
  const expected = JSON.parse(canonicalJson(approval)) as Approval;
  if (
    !expected ||
    typeof expected !== 'object' ||
    Array.isArray(expected) ||
    Object.keys(expected).sort().join(',') !==
      'acknowledgeUncertainCharges,approvedCapUsd,confirmCost,previewToken,requestId,rootId,version' ||
    expected.version !== 2 ||
    [expected.rootId, expected.requestId, expected.previewToken].some(
      (value) => typeof value !== 'string' || !value || value.length > 512,
    ) ||
    typeof expected.approvedCapUsd !== 'number' ||
    !Number.isFinite(expected.approvedCapUsd) ||
    expected.approvedCapUsd < 0 ||
    expected.approvedCapUsd >= 1e100 ||
    expected.confirmCost !== true ||
    expected.acknowledgeUncertainCharges !== true
  )
    throw new Error('Invalid strict v2 approval');
  return db
    .transaction((): AcceptedReconciliation => {
      assertStrictV2AcceptedEvidenceSchema(db);
      const receipt = findStrictV2Decision(db, expected.rootId, expected.requestId);
      if (!receipt) return { status: 'pending_or_unknown', admissionAllowed: false };
      if (canonicalJson(receipt.approval) !== canonicalJson(expected))
        return { status: 'unverified_mismatch', admissionAllowed: false };
      if (receipt.decision !== 'accepted')
        return { status: 'rejected_unverified', admissionAllowed: false };
      return inspectAccepted(db, expected.rootId, expected.requestId, contract);
    })
    .deferred();
}

/**
 * Classify only unverified persisted evidence. Experimental writers can produce
 * both accepted and rejected decisions without authoritative provenance.
 * This read never authorizes execution or returns decision details.
 */
export function lookupStrictV2AcceptedProvenance(
  db: Database.Database,
  rootId: string,
  requestId: string,
): StrictV2AcceptedProvenanceLookup {
  if (db.inTransaction)
    throw new Error('Strict v2 provenance lookup cannot run inside another transaction');
  return db
    .transaction((): StrictV2AcceptedProvenanceLookup => {
      assertStrictV2AcceptedEvidenceSchema(db);
      const receipt = findStrictV2Decision(db, rootId, requestId);
      if (!receipt) return { status: 'pending_or_unknown' };
      if (receipt.decision === 'accepted') return { status: 'accepted_unverified' };
      return { status: 'rejected_unverified' };
    })
    .deferred();
}
