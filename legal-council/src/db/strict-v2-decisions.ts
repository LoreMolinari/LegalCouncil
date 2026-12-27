import type Database from 'better-sqlite3';
import type { StrictV2Approval, StrictV2Decision } from '../types/strict-v2-decision.js';
import { canonicalJson, canonicalJsonSha256, decodeCanonicalBlob } from './strict-v2-canonical.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';

export type { StrictV2Decision } from '../types/strict-v2-decision.js';
interface Row {
  approval_bytes: Buffer;
  approval_sha256: string;
  receipt_bytes: Buffer;
  receipt_sha256: string;
  decision: string;
  code: string;
  generation: number | null;
  decided_at: string;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

function validateApproval(approval: StrictV2Approval): void {
  const keys = [
    'version',
    'rootId',
    'requestId',
    'previewToken',
    'approvedCapUsd',
    'confirmCost',
    'acknowledgeUncertainCharges',
  ];
  if (
    !approval ||
    typeof approval !== 'object' ||
    Object.keys(approval).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(approval, key)) ||
    approval.version !== 2 ||
    !validId(approval.rootId) ||
    !validId(approval.requestId) ||
    !validId(approval.previewToken) ||
    !Number.isFinite(approval.approvedCapUsd) ||
    approval.approvedCapUsd < 0 ||
    approval.approvedCapUsd >= 1e100 ||
    approval.confirmCost !== true ||
    approval.acknowledgeUncertainCharges !== true
  )
    throw new Error('Invalid strict v2 approval');
}

export function copyStrictV2Approval(approval: StrictV2Approval): StrictV2Approval {
  const terms = JSON.parse(canonicalJson(approval)) as StrictV2Approval;
  validateApproval(terms);
  return terms;
}

function decode(bytes: Buffer, hash: string): unknown {
  return decodeCanonicalBlob(bytes, hash);
}

/** Raw, untrusted evidence only. Missing does not prove an earlier POST cannot still commit. */
export function findStrictV2Decision(
  db: Database.Database,
  rootId: string,
  requestId: string,
): StrictV2Decision | null {
  if (!validId(rootId) || !validId(requestId)) throw new Error('Invalid decision identity');
  const row = db
    .prepare(
      `SELECT approval_bytes, approval_sha256, receipt_bytes, receipt_sha256,
    decision, code, generation, decided_at FROM strict_v2_resume_decisions WHERE root_id = ? AND request_id = ?`,
    )
    .get(rootId, requestId) as Row | undefined;
  if (!row) return null;
  const approval = decode(row.approval_bytes, row.approval_sha256) as StrictV2Approval;
  validateApproval(approval);
  const receipt = decode(row.receipt_bytes, row.receipt_sha256);
  const expected = {
    approval,
    decision: row.decision,
    code: row.code,
    generation: row.generation,
    decidedAt: row.decided_at,
  };
  if (
    approval.rootId !== rootId ||
    approval.requestId !== requestId ||
    !validId(row.code) ||
    !validId(row.decided_at) ||
    !(
      (row.decision === 'accepted' &&
        Number.isSafeInteger(row.generation) &&
        row.generation! > 0) ||
      (row.decision === 'rejected' && row.generation === null)
    ) ||
    canonicalJson(receipt) !== canonicalJson(expected)
  )
    throw new Error('Inconsistent strict v2 decision');
  return expected as StrictV2Decision;
}

/**
 * First lookup for a prospective admission, under the DB-owned immediate lock. This checks
 * payload identity only. Existing accepted rows cannot be trusted until admission provenance and
 * worker ownership are proven; do not let this helper replay them as authority.
 */
export function findExactStrictV2Decision(
  db: Database.Database,
  approval: StrictV2Approval,
): StrictV2Decision | null {
  assertStrictV2Transaction(db);
  validateApproval(approval);
  const prior = findStrictV2Decision(db, approval.rootId, approval.requestId);
  if (prior && canonicalJson(prior.approval) !== canonicalJson(approval))
    throw new Error('Strict v2 approval conflict');
  if (prior?.decision === 'accepted')
    throw new Error('Strict v2 accepted decision lacks verified admission provenance');
  return prior;
}

/**
 * Records provisional rejections only. Accepted decisions require matching atomic admission,
 * worker binding and history writers, none of which are integrated. Not an admission API.
 */
export function recordStrictV2Decision(
  db: Database.Database,
  decision: StrictV2Decision,
): StrictV2Decision {
  const prior = findExactStrictV2Decision(db, decision.approval);
  if (prior) return prior;
  if (decision.decision === 'accepted')
    throw new Error('Strict v2 acceptance is disabled: admission provenance is not implemented');
  if (
    !validId(decision.code) ||
    !validId(decision.decidedAt) ||
    decision.decision !== 'rejected' ||
    decision.generation !== null
  )
    throw new Error('Invalid strict v2 decision');
  if (
    canonicalJson(decision) !==
    canonicalJson({
      approval: decision.approval,
      decision: decision.decision,
      code: decision.code,
      generation: decision.generation,
      decidedAt: decision.decidedAt,
    })
  )
    throw new Error('Invalid strict v2 decision shape');
  const approval = canonicalJson(decision.approval);
  const receipt = canonicalJson(decision);
  db.prepare(
    `INSERT INTO strict_v2_resume_decisions (root_id, request_id, approval_bytes, approval_sha256,
    decision, code, receipt_bytes, receipt_sha256, generation, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    decision.approval.rootId,
    decision.approval.requestId,
    Buffer.from(approval),
    canonicalJsonSha256(decision.approval),
    decision.decision,
    decision.code,
    Buffer.from(receipt),
    canonicalJsonSha256(decision),
    decision.generation,
    decision.decidedAt,
  );
  return decision;
}
