import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import type { StrictV2AcceptedPricingContract } from '../types/strict-v2-replay-contract.js';
import { strictSchemaState, strictSchemaTables } from './strict-isolation-schema.js';
import {
  assertStrictV2AcceptedEvidenceSchema,
  inspectStrictV2AcceptedEvidenceInSnapshot,
  inspectStrictV2AcceptedEvidence,
} from './strict-v2-accepted-provenance.js';
import { canonicalJson, canonicalJsonSha256 } from './strict-v2-canonical.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';
import {
  copyStrictV2Approval,
  findExactStrictV2Decision,
  findStrictV2Decision,
  type StrictV2Decision,
} from './strict-v2-decisions.js';
import {
  assertStrictV2RefusalProvenance,
  assertStrictV2RefusalSchema,
} from './strict-v2-refusal-provenance.js';

export const STRICT_V2_ACCEPTED_RECEIPT_VERSION = 14;
export const STRICT_V2_ACCEPTED_RECEIPT_SQL = `
CREATE TABLE strict_v2_accepted_provenance (
  root_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  receipt_sha256 TEXT NOT NULL CHECK (length(receipt_sha256) = 64 AND receipt_sha256 NOT GLOB '*[^0-9a-f]*'),
  PRIMARY KEY (root_id, request_id),
  FOREIGN KEY (root_id, request_id) REFERENCES strict_v2_resume_decisions(root_id, request_id)
);
CREATE TRIGGER strict_v2_accepted_provenance_no_update BEFORE UPDATE ON strict_v2_accepted_provenance
BEGIN SELECT RAISE(ABORT, 'strict v2 accepted provenance is append-only'); END;
CREATE TRIGGER strict_v2_accepted_provenance_no_delete BEFORE DELETE ON strict_v2_accepted_provenance
BEGIN SELECT RAISE(ABORT, 'strict v2 accepted provenance is append-only'); END;
CREATE TRIGGER strict_v2_accepted_provenance_no_replace BEFORE INSERT ON strict_v2_accepted_provenance
WHEN EXISTS (SELECT 1 FROM strict_v2_accepted_provenance WHERE root_id = NEW.root_id AND request_id = NEW.request_id)
BEGIN SELECT RAISE(ABORT, 'strict v2 accepted provenance already exists'); END;
`;

const tables = strictSchemaTables(STRICT_V2_ACCEPTED_RECEIPT_SQL);
const triggers = [
  ...STRICT_V2_ACCEPTED_RECEIPT_SQL.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\bEND;/g),
].map((match) => ({ name: match[1], sql: match[0].slice(0, -1) }));
const checksum = createHash('sha256')
  .update(STRICT_V2_ACCEPTED_RECEIPT_SQL)
  .digest('hex')
  .slice(0, 16);

function assertStrictV2AcceptedReceiptSchema(db: Database.Database): void {
  const marker = db
    .prepare('SELECT checksum FROM main._migrations WHERE version = ?')
    .get(STRICT_V2_ACCEPTED_RECEIPT_VERSION) as { checksum: string } | undefined;
  if (
    marker?.checksum !== checksum ||
    strictSchemaState(db, tables) !== 'valid' ||
    triggers.some(({ name, sql }) => {
      const row = db.prepare('SELECT sql FROM main.sqlite_master WHERE name = ?').get(name) as
        { sql: string | null } | undefined;
      return row?.sql !== sql;
    }) ||
    db.prepare('PRAGMA main.foreign_key_check(strict_v2_accepted_provenance)').all().length > 0 ||
    db
      .prepare(
        "SELECT 1 FROM temp.sqlite_master WHERE name = 'strict_v2_accepted_provenance' COLLATE NOCASE",
      )
      .get()
  )
    throw new Error('Strict v2 accepted provenance schema unavailable or invalid');
}

function assertNoContradictoryRefusal(
  db: Database.Database,
  rootId: string,
  requestId: string,
): void {
  assertStrictV2RefusalSchema(db);
  if (
    db
      .prepare(
        'SELECT 1 FROM main.strict_v2_refusal_provenance WHERE root_id = ? AND request_id = ?',
      )
      .get(rootId, requestId)
  )
    throw new Error('Contradictory strict v2 admission provenance');
}

/**
 * The callback reserves the full cap and writes all admission evidence inside
 * this same strict transaction. Existing decisions cannot be backfilled.
 * This proves only the cooperating local write boundary, not admission gates.
 */
export function writeStrictV2AcceptedReceipt(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  writeAdmission: () => StrictV2Decision,
  contract?: StrictV2AcceptedPricingContract,
): StrictV2Decision {
  assertStrictV2Transaction(db);
  assertStrictV2AcceptedReceiptSchema(db);
  assertStrictV2AcceptedEvidenceSchema(db);
  const terms = copyStrictV2Approval(approval);
  assertNoContradictoryRefusal(db, terms.rootId, terms.requestId);
  if (findStrictV2Decision(db, terms.rootId, terms.requestId))
    throw new Error('Strict v2 accepted provenance cannot backfill a decision');
  findExactStrictV2Decision(db, terms);
  const priorGeneration = db
    .prepare('SELECT active_generation FROM main.strict_v2_roots WHERE root_id = ?')
    .get(terms.rootId) as { active_generation: number } | undefined;
  if (!priorGeneration) throw new Error('Strict v2 accepted root unavailable');
  const receipt = writeAdmission();
  assertStrictV2Transaction(db);
  assertStrictV2AcceptedReceiptSchema(db);
  assertNoContradictoryRefusal(db, terms.rootId, terms.requestId);
  if (
    receipt.decision !== 'accepted' ||
    receipt.code !== 'accepted' ||
    receipt.generation !== priorGeneration.active_generation + 1 ||
    canonicalJson(receipt.approval) !== canonicalJson(terms) ||
    canonicalJson(findStrictV2Decision(db, terms.rootId, terms.requestId)) !==
      canonicalJson(receipt)
  )
    throw new Error('Invalid strict v2 accepted receipt');
  const evidence = inspectStrictV2AcceptedEvidence(db, terms.rootId, terms.requestId, contract);
  if (canonicalJson(evidence.receipt) !== canonicalJson(receipt))
    throw new Error('Inconsistent strict v2 accepted receipt');
  db.prepare(
    `INSERT INTO main.strict_v2_accepted_provenance (root_id, request_id, receipt_sha256)
     VALUES (?, ?, ?)`,
  ).run(terms.rootId, terms.requestId, canonicalJsonSha256(receipt));
  assertStrictV2Transaction(db);
  assertStrictV2AcceptedReceiptSchema(db);
  assertNoContradictoryRefusal(db, terms.rootId, terms.requestId);
  const result = readAtomicDecision(db, terms.rootId, terms.requestId, contract);
  if (result.status !== 'recorded' || canonicalJson(result.receipt) !== canonicalJson(receipt))
    throw new Error('Invalid strict v2 accepted provenance');
  return receipt;
}

/**
 * Reconciliation of a cooperating writer's marker is not authorization to
 * resume, proof of authenticated approval, or proof of current ownership.
 */
export function inspectStrictV2AtomicAcceptedReceipt(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  contract?: StrictV2AcceptedPricingContract,
):
  | { status: 'pending_or_unknown' | 'unverified' | 'conflict'; admissionAllowed: false }
  | {
      status: 'atomic_local_receipt';
      admissionAllowed: false;
      receipt: StrictV2Decision;
    } {
  if (db.inTransaction) throw new Error('Strict v2 accepted lookup cannot nest in a transaction');
  const terms = copyStrictV2Approval(approval);
  return db
    .transaction(() => {
      assertStrictV2AcceptedReceiptSchema(db);
      assertStrictV2AcceptedEvidenceSchema(db);
      const receipt = findStrictV2Decision(db, terms.rootId, terms.requestId);
      if (!receipt)
        return { status: 'pending_or_unknown' as const, admissionAllowed: false as const };
      const marker = db
        .prepare(
          'SELECT receipt_sha256 FROM main.strict_v2_accepted_provenance WHERE root_id = ? AND request_id = ?',
        )
        .get(terms.rootId, terms.requestId) as { receipt_sha256: string } | undefined;
      if (!marker) return { status: 'unverified' as const, admissionAllowed: false as const };
      assertNoContradictoryRefusal(db, terms.rootId, terms.requestId);
      if (
        receipt.decision !== 'accepted' ||
        receipt.code !== 'accepted' ||
        marker.receipt_sha256 !== canonicalJsonSha256(receipt)
      )
        throw new Error('Invalid strict v2 accepted provenance');
      inspectStrictV2AcceptedEvidenceInSnapshot(db, terms.rootId, terms.requestId, contract);
      if (canonicalJson(receipt.approval) !== canonicalJson(terms))
        return { status: 'conflict' as const, admissionAllowed: false as const };
      return { status: 'atomic_local_receipt' as const, admissionAllowed: false as const, receipt };
    })
    .deferred();
}

type AtomicDecisionLookup =
  | { status: 'pending_or_unknown' | 'unverified' | 'conflict'; admissionAllowed: false }
  | { status: 'recorded'; admissionAllowed: false; receipt: StrictV2Decision };

function readAtomicDecision(
  db: Database.Database,
  rootId: string,
  requestId: string,
  contract?: StrictV2AcceptedPricingContract,
): AtomicDecisionLookup {
  assertStrictV2AcceptedReceiptSchema(db);
  assertStrictV2AcceptedEvidenceSchema(db);
  assertStrictV2RefusalSchema(db);
  const receipt = findStrictV2Decision(db, rootId, requestId);
  if (!receipt) return { status: 'pending_or_unknown', admissionAllowed: false };
  const accepted = db
    .prepare(
      'SELECT receipt_sha256 FROM main.strict_v2_accepted_provenance WHERE root_id = ? AND request_id = ?',
    )
    .get(rootId, requestId) as { receipt_sha256: string } | undefined;
  const refusal = db
    .prepare('SELECT 1 FROM main.strict_v2_refusal_provenance WHERE root_id = ? AND request_id = ?')
    .get(rootId, requestId);
  if (accepted && refusal) throw new Error('Contradictory strict v2 admission provenance');
  if (!accepted && !refusal) return { status: 'unverified', admissionAllowed: false };
  if (accepted) {
    if (
      receipt.decision !== 'accepted' ||
      receipt.code !== 'accepted' ||
      accepted.receipt_sha256 !== canonicalJsonSha256(receipt)
    )
      throw new Error('Invalid strict v2 accepted provenance');
    inspectStrictV2AcceptedEvidenceInSnapshot(db, rootId, requestId, contract);
  } else {
    assertStrictV2RefusalProvenance(db, receipt);
  }
  return { status: 'recorded', admissionAllowed: false, receipt };
}

/** Read a committed cooperating-writer decision; this never grants execution authority. */
export function lookupStrictV2AtomicDecision(
  db: Database.Database,
  rootId: string,
  requestId: string,
  contract?: StrictV2AcceptedPricingContract,
): AtomicDecisionLookup {
  if (db.inTransaction) throw new Error('Strict v2 receipt lookup cannot nest in a transaction');
  return db.transaction(() => readAtomicDecision(db, rootId, requestId, contract)).deferred();
}

export function lookupStrictV2AtomicDecisionInTransaction(
  db: Database.Database,
  rootId: string,
  requestId: string,
  contract?: StrictV2AcceptedPricingContract,
): AtomicDecisionLookup {
  assertStrictV2Transaction(db);
  return readAtomicDecision(db, rootId, requestId, contract);
}

/** Compare exact approval terms only after verifying the stored decision's provenance. */
export function reconcileStrictV2AtomicDecision(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  contract?: StrictV2AcceptedPricingContract,
): AtomicDecisionLookup {
  if (db.inTransaction)
    throw new Error('Strict v2 receipt reconciliation cannot nest in a transaction');
  const terms = copyStrictV2Approval(approval);
  return db.transaction(() => reconcileAtomicDecision(db, terms, contract)).deferred();
}

export function reconcileStrictV2AtomicDecisionInTransaction(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  contract?: StrictV2AcceptedPricingContract,
): AtomicDecisionLookup {
  assertStrictV2Transaction(db);
  return reconcileAtomicDecision(db, copyStrictV2Approval(approval), contract);
}

function reconcileAtomicDecision(
  db: Database.Database,
  terms: StrictV2Decision['approval'],
  contract?: StrictV2AcceptedPricingContract,
): AtomicDecisionLookup {
  const result = readAtomicDecision(db, terms.rootId, terms.requestId, contract);
  if (
    result.status === 'recorded' &&
    canonicalJson(result.receipt.approval) !== canonicalJson(terms)
  )
    return { status: 'conflict', admissionAllowed: false };
  return result;
}

/**
 * Experimental exact retries may still replay old unmarked decisions, but a
 * present marker must match and can never upgrade an old decision.
 */
export function assertStrictV2AcceptedMarkerIfPresent(
  db: Database.Database,
  receipt: StrictV2Decision,
): void {
  assertStrictV2Transaction(db);
  assertStrictV2AcceptedReceiptSchema(db);
  assertStrictV2AcceptedEvidenceSchema(db);
  const marker = db
    .prepare(
      'SELECT receipt_sha256 FROM main.strict_v2_accepted_provenance WHERE root_id = ? AND request_id = ?',
    )
    .get(receipt.approval.rootId, receipt.approval.requestId) as
    { receipt_sha256: string } | undefined;
  if (marker) assertNoContradictoryRefusal(db, receipt.approval.rootId, receipt.approval.requestId);
  if (
    marker &&
    (receipt.decision !== 'accepted' ||
      receipt.code !== 'accepted' ||
      marker.receipt_sha256 !== canonicalJsonSha256(receipt))
  )
    throw new Error('Invalid strict v2 accepted provenance');
}
