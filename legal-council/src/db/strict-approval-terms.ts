import type Database from 'better-sqlite3';
import type { ResumeApproval } from '../types/run-resume.js';
import { canonicalJson, canonicalJsonSha256, verifyCanonicalJson } from './strict-integrity.js';

/** Payload binding only; it is not evidence of admission or a receipt. */
interface StrictApprovalTerms {
  rootId: string;
  approval: ResumeApproval;
}

interface EncodedApprovalTerms {
  json: string;
  sha256: string;
}

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.trim() === value && !value.includes('\0')
  );
}

function validateTerms(value: unknown): asserts value is StrictApprovalTerms {
  canonicalJson(value);
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid approval terms');
  const terms = value as Record<string, unknown>;
  if (Object.keys(terms).sort().join(',') !== 'approval,rootId' || !validId(terms.rootId))
    throw new Error('Invalid approval terms');
  const approval = terms.approval;
  if (!approval || typeof approval !== 'object' || Array.isArray(approval))
    throw new Error('Invalid approval terms');
  const a = approval as Record<string, unknown>;
  if (
    Object.keys(a).sort().join(',') !==
      'acknowledgeUncertainCharges,approvedCapUsd,confirmCost,previewToken,requestId' ||
    !validId(a.requestId) ||
    !validId(a.previewToken) ||
    typeof a.approvedCapUsd !== 'number' ||
    !Number.isFinite(a.approvedCapUsd) ||
    a.approvedCapUsd <= 0 ||
    a.confirmCost !== true ||
    a.acknowledgeUncertainCharges !== true
  )
    throw new Error('Invalid approval terms');
}

/** Encode all original terms, including the root and request ID, for exact semantic replay. */
export function encodeStrictApprovalTerms(
  rootId: string,
  approval: ResumeApproval,
): EncodedApprovalTerms {
  const terms: StrictApprovalTerms = { rootId, approval };
  validateTerms(terms);
  return { json: canonicalJson(terms), sha256: canonicalJsonSha256(terms) };
}

/** Decode and verify stored terms; a hash by itself is not an admission receipt. */
export function decodeStrictApprovalTerms(json: unknown, sha256: unknown): StrictApprovalTerms {
  if (typeof json !== 'string' || !verifyCanonicalJson(json, sha256))
    throw new Error('Invalid approval terms');
  const terms: unknown = JSON.parse(json);
  validateTerms(terms);
  return terms;
}

/** Compare the full stored payload, not only its digest. */
export function matchesStrictApprovalTerms(
  storedJson: unknown,
  storedSha256: unknown,
  rootId: string,
  approval: ResumeApproval,
): boolean {
  try {
    decodeStrictApprovalTerms(storedJson, storedSha256);
    return storedJson === encodeStrictApprovalTerms(rootId, approval).json;
  } catch {
    return false;
  }
}

// Quarantined legacy prototype entry points. They cannot prove reservation, identity,
// admission provenance, or exact replay for rejected decisions. Never interpret their
// records as receipts. strict-v2-decisions is the sole provisional evidence format.
export function insertStrictAdmission(
  _db: Database.Database,
  _rootId: string,
  _requestId: string,
  _approvalJson: string,
  _approvalSha256: string,
  _credentialScope: string,
  _generation: number,
): never {
  throw new Error('Prototype admission is disabled');
}

export function insertStrictAdmissionRejected(
  _db: Database.Database,
  _rootId: string,
  _requestId: string,
  _rejectionCode: string,
  _rejectionJson: string,
): never {
  throw new Error('Prototype admission is disabled');
}

export function getStrictAdmission(
  _db: Database.Database,
  _rootId: string,
  _requestId: string,
): never {
  throw new Error('Prototype reconciliation is disabled');
}

export function getStrictAdmissionAndMatch(
  _db: Database.Database,
  _rootId: string,
  _requestId: string,
  _approval: ResumeApproval,
): never {
  throw new Error('Prototype reconciliation is disabled');
}
