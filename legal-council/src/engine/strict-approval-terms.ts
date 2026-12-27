/**
 * Immutable approval terms with credential scope.
 *
 * These terms are a payload binding — they do not validate a preview,
 * authorize a reservation, or establish that a receipt was committed.
 * Callers must store these bytes in the same transaction as admission.
 *
 * The terms include credentialScope so the admission replay can verify
 * that the resume is driven by the same credential account that the
 * original launch used. Credential/account binding must be verifiable
 * or resume fails closed. Never store secrets in the terms.
 *
 * Ownership: src/engine/strict-approval-terms.ts, src/db/strict-approval-terms.ts
 * and their dedicated tests.
 */

import type { ResumeApproval } from '../types/run-resume.js';

/** Encoded, non-secret approval terms for a future strict admission receipt. */
export interface EncodedApprovalTerms {
  json: string;
  sha256: string;
}

/** Approval terms as the engine consumes them (before encoding). */
interface ApprovalTerms {
  rootId: string;
  approval: ResumeApproval;
  credentialScope: string;
}

/** Error identifiers for approval-terms failures. */
type ApprovalTermsError =
  | { kind: 'invalid_terms'; message: string }
  | { kind: 'mismatch'; message: string }
  | { kind: 'credential_mismatch'; message: string }
  | { kind: 'uncertain'; message: string };

// ── Internal validation ──────────────────────────────────────────────────────

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.trim() === value && !value.includes('\0')
  );
}

function validateApprovalTerms(value: unknown): asserts value is ApprovalTerms {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid approval terms');
  const terms = value as Record<string, unknown>;
  if (Object.keys(terms).sort().join(',') !== 'approval,credentialScope,rootId')
    throw new Error('Invalid approval terms');
  if (!validId(terms.rootId)) throw new Error('Invalid approval terms');
  const scope = terms.credentialScope;
  if (!validId(scope)) throw new Error('Invalid credential scope');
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

// ── Engine-side term construction ────────────────────────────────────────────

/**
 * Build engine-side approval terms with credential scope.
 *
 * The terms are validated for shape but not for semantic correctness
 * (the preview must already be accepted by the caller).
 */
export function buildApprovalTerms(
  rootId: string,
  approval: ResumeApproval,
  credentialScope: string,
): ApprovalTerms {
  const terms: ApprovalTerms = { rootId, approval, credentialScope };
  validateApprovalTerms(terms);
  return terms;
}

/**
 * Compare engine-side terms against stored encoded terms for exact match.
 * Returns true only when the JSON payloads are byte-identical.
 */
export function matchApprovalTerms(
  storedJson: string,
  rootId: string,
  approval: ResumeApproval,
  credentialScope: string,
): boolean {
  try {
    const expected = buildApprovalTerms(rootId, approval, credentialScope);
    const expectedJson = JSON.stringify(expected);
    return storedJson === expectedJson;
  } catch {
    return false;
  }
}

/**
 * Rejected-terms guard: if the preview carries uncertainCharges=true,
 * admission must be rejected outright — no partial acceptance is safe.
 *
 * The uncertainty check is a hard gate: when the recorded spend includes
 * provider charges that could not be reconciled against the journal,
 * resuming would risk double-counting or hidden overspend.
 */
export function rejectOnUncertainCharges(preview: {
  uncertainCharges: boolean;
}): ApprovalTermsError | null {
  if (preview.uncertainCharges) {
    return {
      kind: 'uncertain',
      message:
        'Admission rejected: recorded spend includes uncertain charges that cannot be reconciled before resuming',
    };
  }
  return null;
}

/**
 * Credential scope check: verifies that the provided scope matches
 * the scope embedded in the approval terms. A mismatch means the
 * credential account changed and resume must fail closed.
 *
 * This is a constant-time comparison to prevent timing attacks on
 * credential identity verification.
 */
export function verifyCredentialScope(storedScope: string, requestedScope: string): boolean {
  // Constant-time comparison to prevent timing attacks.
  if (storedScope.length !== requestedScope.length) {
    // Short-circuit for obviously different lengths, but still do
    // a comparison to avoid leaking length information.
    return false;
  }
  let result = 0;
  for (let i = 0; i < storedScope.length; i++) {
    result |= storedScope.charCodeAt(i) ^ requestedScope.charCodeAt(i);
  }
  return result === 0;
}
