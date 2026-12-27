import type Database from 'better-sqlite3';
import { assertAdmissionSchema } from './strict-v2-admission-schema.js';
import { canonicalJson } from './strict-v2-canonical.js';
import { findStrictV2Decision, type StrictV2Decision } from './strict-v2-decisions.js';

type Approval = StrictV2Decision['approval'];

type DiagnosticReconciliation =
  | { status: 'pending_or_unknown' }
  | { status: 'unverified_match' }
  | { status: 'unverified_mismatch' };

/**
 * Compare a journaled approval with one committed decision in a single read
 * snapshot. Neither a match nor a mismatch establishes decision authority;
 * absence also includes requests that may still commit.
 */
export function inspectStrictV2ApprovalReconciliation(
  db: Database.Database,
  approval: Approval,
): DiagnosticReconciliation {
  if (db.inTransaction)
    throw new Error('Strict v2 approval reconciliation cannot nest in a transaction');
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
    .transaction((): DiagnosticReconciliation => {
      assertAdmissionSchema(db);
      const decision = findStrictV2Decision(db, expected.rootId, expected.requestId);
      if (!decision) return { status: 'pending_or_unknown' };
      return {
        status:
          canonicalJson(decision.approval) === canonicalJson(expected)
            ? 'unverified_match'
            : 'unverified_mismatch',
      };
    })
    .deferred();
}
