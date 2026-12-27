import type Database from 'better-sqlite3';
import type { StrictV2Compatibility } from '../types/strict-v2-history.js';
import type {
  StrictV2GenerationContract,
  StrictV2GenerationPolicy,
} from '../types/strict-v2-replay-contract.js';
import {
  checkAdmissionPrecondition,
  ExperimentalBudgetExceeded,
  readStrictV2Budget,
  reserveExperimentalStrictV2Cap,
} from './strict-v2-admission-budget.js';
import type { GlobalBudgetReader } from './global-budget-check.js';
import {
  assertStrictV2AcceptedMarkerIfPresent,
  writeStrictV2AcceptedReceipt,
} from './strict-v2-accepted-receipt.js';
import { assertAdmissionSchema, insertExperimentalReceipt } from './strict-v2-admission-schema.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-adapter-generations.js';
import { canonicalJson, canonicalJsonSha256 } from './strict-v2-canonical.js';
import { strictV2Write } from './strict-v2-connection.js';
import { appendStrictV2Event } from './strict-v2-journal.js';
import { checkExperimentalAdmissionReceipts, previewStrictV2 } from './strict-v2-preview.js';
import { collectStrictV2RawHistory } from './strict-v2-history.js';
import {
  findExactStrictV2Decision,
  findStrictV2Decision,
  recordStrictV2Decision,
  type StrictV2Decision,
} from './strict-v2-decisions.js';
import { recordStrictV2ProvenancedRefusal } from './strict-v2-refusal-provenance.js';
import { withStrictV2StartupIntent } from './strict-v2-startup-intent.js';

type StrictV2AdmissionApproval = StrictV2Decision['approval'];
type StrictV2Validate = Parameters<typeof previewStrictV2>[3];

type StrictV2AdmissionResult = {
  replayed: boolean;
  receipt: StrictV2Decision;
};

type StrictV2AdmissionLookup =
  { status: 'recorded'; receipt: StrictV2Decision } | { status: 'pending_or_unknown' };

/**
 * Persist a fail-closed admission decision under the owned immediate transaction.
 * This is not authorization to reserve a budget, create an attempt, or spawn a worker.
 */
export function decideStrictV2Admission(
  db: Database.Database,
  approval: StrictV2AdmissionApproval,
): StrictV2AdmissionResult {
  const terms = JSON.parse(canonicalJson(approval)) as StrictV2AdmissionApproval;
  return strictV2Write(db, () => {
    assertAdmissionSchema(db);
    const prior = findExactStrictV2Decision(db, terms);
    if (prior) return { replayed: true, receipt: prior };
    const receipt = recordStrictV2Decision(db, {
      approval: terms,
      decision: 'rejected',
      code: 'admission_unavailable',
      generation: null,
      decidedAt: new Date().toISOString(),
    });
    return { replayed: false, receipt };
  });
}

/**
 * Experimental stale-preview check and refusal in one owned write transaction.
 * The supplied compatibility and validator are trusted diagnostic inputs, not an
 * independently authenticated provider binding. This never authorizes execution.
 */
export function decideStrictV2DiagnosticAdmission(
  db: Database.Database,
  approval: StrictV2AdmissionApproval,
  compatibility: StrictV2Compatibility,
  validate: StrictV2Validate,
  readBudget: GlobalBudgetReader,
): StrictV2AdmissionResult {
  const terms = JSON.parse(canonicalJson(approval)) as StrictV2AdmissionApproval;
  return strictV2Write(db, () => {
    assertAdmissionSchema(db);
    const prior = findExactStrictV2Decision(db, terms);
    if (prior) return { replayed: true, receipt: prior };
    const preview = previewStrictV2(db, terms.rootId, compatibility, validate, readBudget);
    const code =
      preview.previewToken !== terms.previewToken
        ? 'stale_preview'
        : !preview.replayValid
          ? 'invalid_history'
          : preview.lifetimeCapUsd !== terms.approvedCapUsd
            ? 'approval_cap_mismatch'
            : 'admission_unavailable';
    const receipt = recordStrictV2Decision(db, {
      approval: terms,
      decision: 'rejected',
      code,
      generation: null,
      decidedAt: new Date().toISOString(),
    });
    return { replayed: false, receipt };
  });
}

interface ExperimentalAdmissionInputs {
  compatibility: StrictV2Compatibility;
  validate: StrictV2Validate;
  generations: StrictV2GenerationContract;
  validateGenerations?: StrictV2GenerationPolicy;
  owner: { processIdentity: string; handshakeNonceId: string };
  operationId: string;
  precondition?: (db: Database.Database) => void;
  startupIntentNonce?: string;
}

function checkExperimentalAdmission(
  db: Database.Database,
  terms: StrictV2AdmissionApproval,
  input: ExperimentalAdmissionInputs,
  readBudget: GlobalBudgetReader,
): { generation: number; retained: boolean } | { code: 'stale_preview' | 'invalid_eligibility' } {
  const preview = previewStrictV2(
    db,
    terms.rootId,
    input.compatibility,
    input.validate,
    readBudget,
    input.generations,
    input.validateGenerations,
  );
  if (preview.previewToken !== terms.previewToken) return { code: 'stale_preview' };
  const run = db.prepare('SELECT status FROM main.runs WHERE id = ?').get(terms.rootId) as
    { status: string } | undefined;
  if ((run?.status !== 'running' && run?.status !== 'errored') || !preview.replayValid)
    return { code: 'invalid_eligibility' };
  const { history, state } = adaptVerifiedStrictV2GenerationHistory(
    db,
    terms.rootId,
    input.compatibility,
    input.generations,
  );
  const previous = state.attempts.at(-1);
  const retained =
    state.status === 'running' && (previous?.state === 'drained' || previous?.state === 'orphaned');
  if (
    (!retained && (state.status !== 'errored' || !preview.replayValid)) ||
    history.root.capUsd !== terms.approvedCapUsd ||
    !Number.isFinite(history.root.spendUsd) ||
    history.root.spendUsd < 0 ||
    history.root.spendUsd >= terms.approvedCapUsd ||
    !previous ||
    previous.state === 'active' ||
    state.calls.some((call) => call.state !== 'committed') ||
    [...state.children.values()].some((child) => !child.terminal && child.openTurn !== null) ||
    ![...state.children.values()].some((child) => !child.terminal)
  )
    return { code: 'invalid_eligibility' };
  const generation = previous.generation + 1;
  if (
    !Number.isSafeInteger(generation) ||
    typeof input.owner.processIdentity !== 'string' ||
    !input.owner.processIdentity ||
    input.owner.processIdentity.length > 512 ||
    typeof input.owner.handshakeNonceId !== 'string' ||
    !input.owner.handshakeNonceId ||
    input.owner.handshakeNonceId.length > 512 ||
    typeof input.operationId !== 'string' ||
    !input.operationId ||
    input.operationId.length > 512
  )
    throw new Error('Invalid experimental admission identity');
  return { generation, retained };
}

function retainedInterruptionRevision(
  db: Database.Database,
  rootId: string,
  generation: number,
): number {
  const revision = db
    .prepare(
      `UPDATE main.strict_v2_roots SET root_revision = root_revision + 1
       WHERE root_id = ? AND active_generation = ? AND root_revision < ?
       RETURNING root_revision`,
    )
    .get(rootId, generation - 1, Number.MAX_SAFE_INTEGER) as { root_revision: number } | undefined;
  if (!revision) throw new Error('Strict v2 root revision conflict');
  return revision.root_revision;
}

function appendRetainedInterruption(
  db: Database.Database,
  terms: StrictV2AdmissionApproval,
  generation: number,
  decidedAt: string,
): void {
  const previous = db
    .prepare(
      `SELECT worker_pid, process_identity, handshake_nonce_id FROM main.strict_v2_attempts
         WHERE root_id = ? AND generation = ? AND state IN ('drained', 'orphaned') AND ended_at IS NOT NULL`,
    )
    .get(terms.rootId, generation - 1) as
    { worker_pid: number; process_identity: string; handshake_nonce_id: string } | undefined;
  if (!previous) throw new Error('Strict v2 retained owner conflict');
  const operationId = `error-v2:${canonicalJsonSha256([terms.rootId, generation - 1])}`;
  const envelope = {
    rootId: terms.rootId,
    generation: generation - 1,
    workerPid: previous.worker_pid,
    processIdentity: previous.process_identity,
    handshakeNonceId: previous.handshake_nonce_id,
    operationId,
    kind: 'error',
    arguments: {},
    child: null,
  };
  const args = Buffer.from(canonicalJson(envelope));
  const argsHash = canonicalJsonSha256(envelope);
  const revision = retainedInterruptionRevision(db, terms.rootId, generation);
  db.prepare(
    `INSERT INTO main.strict_v2_journal
       (root_id, root_revision, protocol_version, operation_id, operation_type, generation,
        child_id, pre_child_revision, post_child_revision, arguments_bytes, arguments_sha256,
        checkpoint_sha256, created_at)
       VALUES (?, ?, 2, ?, 'error', ?, NULL, NULL, NULL, ?, ?, NULL, ?)`,
  ).run(terms.rootId, revision, operationId, generation - 1, args, argsHash, decidedAt);
  db.prepare(
    `INSERT INTO main.strict_v2_operation_receipts
       (operation_id, root_id, generation, kind, arguments_bytes, arguments_sha256,
        result_bytes, result_sha256) VALUES (?, ?, ?, 'error', ?, ?, ?, ?)`,
  ).run(
    operationId,
    terms.rootId,
    generation - 1,
    args,
    argsHash,
    Buffer.from(canonicalJson(null)),
    canonicalJsonSha256(null),
  );
}

function appendExperimentalAdmission(
  db: Database.Database,
  terms: StrictV2AdmissionApproval,
  input: ExperimentalAdmissionInputs,
  generation: number,
  retained: boolean,
): StrictV2Decision {
  const decidedAt = new Date().toISOString();
  if (retained) appendRetainedInterruption(db, terms, generation, decidedAt);
  const owner = db
    .prepare(
      `UPDATE main.runs SET owner_pid = ?, heartbeat_at = ?
       WHERE id = ? AND parent_run_id IS NULL AND status = 'running' AND cost_cap_usd = ?`,
    )
    .run(process.pid, decidedAt, terms.rootId, terms.approvedCapUsd);
  if (owner.changes !== 1) throw new Error('Strict v2 admission owner conflict');
  db.prepare(
    `INSERT INTO strict_v2_attempts
     (root_id, generation, worker_pid, process_identity, handshake_nonce_id, state, started_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?)`,
  ).run(
    terms.rootId,
    generation,
    process.pid,
    input.owner.processIdentity,
    input.owner.handshakeNonceId,
    decidedAt,
  );
  const changed = db
    .prepare(
      'UPDATE strict_v2_roots SET active_generation = ? WHERE root_id = ? AND active_generation = ?',
    )
    .run(generation, terms.rootId, generation - 1);
  if (changed.changes !== 1) throw new Error('Strict v2 generation conflict');
  appendStrictV2Event(
    db,
    {
      rootId: terms.rootId,
      generation,
      workerPid: process.pid,
      processIdentity: input.owner.processIdentity,
      handshakeNonceId: input.owner.handshakeNonceId,
      operationId: input.operationId,
      kind: 'resume',
      arguments: {
        requestId: terms.requestId,
        previewToken: terms.previewToken,
        approvedCapUsd: terms.approvedCapUsd,
      },
      createdAt: decidedAt,
    },
    null,
  );
  return { approval: terms, decision: 'accepted', code: 'accepted', generation, decidedAt };
}

function rejectExperimentalAdmission(
  db: Database.Database,
  approval: StrictV2AdmissionApproval,
  code: string,
): StrictV2AdmissionResult {
  const receipt = recordStrictV2ProvenancedRefusal(db, {
    approval,
    decision: 'rejected',
    code,
    generation: null,
    decidedAt: new Date().toISOString(),
  });
  return { replayed: false, receipt };
}

export function admitExperimentalStrictV2(
  db: Database.Database,
  approval: StrictV2AdmissionApproval,
  input: ExperimentalAdmissionInputs,
  readBudget: GlobalBudgetReader,
): StrictV2AdmissionResult {
  const terms = JSON.parse(canonicalJson(approval)) as StrictV2AdmissionApproval;
  return strictV2Write(db, () => {
    assertAdmissionSchema(db);
    return withStrictV2StartupIntent(db, terms, input.startupIntentNonce, () =>
      decideExperimentalAdmission(db, terms, input, readBudget),
    );
  });
}

function decideExperimentalAdmission(
  db: Database.Database,
  terms: StrictV2AdmissionApproval,
  input: ExperimentalAdmissionInputs,
  readBudget: GlobalBudgetReader,
): StrictV2AdmissionResult {
  const prior = findStrictV2Decision(db, terms.rootId, terms.requestId);
  if (prior) {
    if (canonicalJson(prior.approval) !== canonicalJson(terms))
      throw new Error('Strict v2 approval conflict');
    if (prior.decision === 'accepted') {
      assertStrictV2AcceptedMarkerIfPresent(db, prior);
      checkExperimentalAdmissionReceipts(collectStrictV2RawHistory(db, terms.rootId));
      adaptVerifiedStrictV2GenerationHistory(
        db,
        terms.rootId,
        input.compatibility,
        input.generations,
      );
    }
    return { replayed: true, receipt: prior };
  }
  findExactStrictV2Decision(db, terms);
  checkAdmissionPrecondition(db, input.precondition);
  const checked = checkExperimentalAdmission(db, terms, input, readBudget);
  if ('code' in checked) return rejectExperimentalAdmission(db, terms, checked.code);
  const { generation, retained } = checked;
  const budget = readStrictV2Budget(db, readBudget);
  let receipt: StrictV2Decision;
  try {
    receipt = writeStrictV2AcceptedReceipt(db, terms, () => {
      reserveExperimentalStrictV2Cap(db, terms.rootId, terms.approvedCapUsd, budget, retained);
      const accepted = appendExperimentalAdmission(db, terms, input, generation, retained);
      insertExperimentalReceipt(db, accepted);
      adaptVerifiedStrictV2GenerationHistory(
        db,
        terms.rootId,
        input.compatibility,
        input.generations,
      );
      return accepted;
    });
  } catch (error) {
    if (!(error instanceof ExperimentalBudgetExceeded)) throw error;
    return rejectExperimentalAdmission(db, terms, 'budget_exceeded');
  }
  return { replayed: false, receipt };
}

/**
 * Read raw persisted evidence; an accepted row is not verified admission authority.
 * Absence cannot distinguish an unknown request from one still in flight.
 */
export function lookupStrictV2Admission(
  db: Database.Database,
  rootId: string,
  requestId: string,
): StrictV2AdmissionLookup {
  if (db.inTransaction)
    throw new Error('Strict v2 admission lookup cannot run inside another transaction');
  const read = (): StrictV2AdmissionLookup => {
    assertAdmissionSchema(db);
    const receipt = findStrictV2Decision(db, rootId, requestId);
    if (!receipt) return { status: 'pending_or_unknown' };
    if (receipt.decision === 'accepted')
      throw new Error('Strict v2 accepted decision lacks verified admission provenance');
    return { status: 'recorded', receipt };
  };
  return db.transaction(read).deferred();
}
