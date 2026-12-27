import type Database from 'better-sqlite3';
import { encodeStrictApprovalTerms } from '../../src/db/strict-approval-terms.js';
import type { ResumeApproval } from '../../src/types/run-resume.js';

/** Deliberately unproven legacy prototype evidence, not an admission or receipt. */
export function insertUnprovenDecision(
  db: Database.Database,
  approval: ResumeApproval,
  decision: 'accepted' | 'rejected' = 'accepted',
): void {
  const terms = encodeStrictApprovalTerms('root', approval);
  db.prepare(
    `INSERT INTO strict_v2_resume_decisions
    (root_id, request_id, approval_bytes, approval_sha256, decision, code,
     receipt_bytes, receipt_sha256, generation, decided_at)
    VALUES ('root', ?, ?, ?, ?, ?, ?, ?, ?, 'now')`,
  ).run(
    approval.requestId,
    Buffer.from(terms.json),
    terms.sha256,
    decision,
    decision === 'accepted' ? 'ok' : 'budget_exceeded',
    Buffer.from(terms.json),
    terms.sha256,
    decision === 'accepted' ? 1 : null,
  );
}
