import type Database from 'better-sqlite3';
import { reconcileStrictV2AtomicDecisionInTransaction } from './strict-v2-accepted-receipt.js';
import { assertAdmissionSchema } from './strict-v2-admission-schema.js';
import { strictV2Write } from './strict-v2-connection.js';
import {
  copyStrictV2Approval,
  findStrictV2Decision,
  type StrictV2Decision,
} from './strict-v2-decisions.js';
import {
  assertStrictV2RefusalSchema,
  recordStrictV2ProvenancedRefusal,
} from './strict-v2-refusal-provenance.js';
import { clearStrictV2StartupIntent } from './strict-v2-startup-intent.js';

type Result =
  | { status: 'pending_or_unknown' | 'unverified' | 'conflict'; admissionAllowed: false }
  | {
      status: 'recorded';
      admissionAllowed: false;
      receipt: StrictV2Decision;
    };

/**
 * Diagnostic reconciliation barrier for cooperating local writers. If no
 * decision exists, atomically records an unconditional refusal for these exact
 * terms. An earlier admission transaction either commits first or rolls back;
 * a later cooperating admission with this request ID must observe the refusal,
 * including one not yet at the database. Other request IDs, old writers,
 * arbitrary SQL, database replacement and remote provider activity are not fenced.
 *
 * Accepted provenance is still experimental, not authenticated approval or
 * permission to execute. A lock error or any invalid evidence is not a result.
 */
export function closeStrictV2Reconciliation(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
): Result {
  const terms = copyStrictV2Approval(approval);
  return strictV2Write(db, () => {
    assertAdmissionSchema(db);
    assertStrictV2RefusalSchema(db);
    if (!findStrictV2Decision(db, terms.rootId, terms.requestId))
      recordStrictV2ProvenancedRefusal(db, {
        approval: terms,
        decision: 'rejected',
        code: 'admission_unavailable',
        generation: null,
        decidedAt: new Date().toISOString(),
      });
    const result = reconcileStrictV2AtomicDecisionInTransaction(db, terms);
    if (result.status === 'recorded') clearStrictV2StartupIntent(db, terms, undefined, true);
    return result;
  });
}
