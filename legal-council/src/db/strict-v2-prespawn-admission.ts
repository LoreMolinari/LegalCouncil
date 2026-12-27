import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { StrictV2Compatibility, StrictV2History } from '../types/strict-v2-history.js';
import type {
  StrictV2AcceptedPricingContract,
  StrictV2GenerationContract,
  StrictV2GenerationPolicy,
} from '../types/strict-v2-replay-contract.js';
import { recordGenerationPricingEvidence } from './generation-pricing-evidence.js';
import {
  writeStrictV2AcceptedReceipt,
  reconcileStrictV2AtomicDecisionInTransaction,
} from './strict-v2-accepted-receipt.js';
import {
  checkAdmissionPrecondition,
  ExperimentalBudgetExceeded,
  readStrictV2Budget,
  reserveExperimentalStrictV2Cap,
} from './strict-v2-admission-budget.js';
import type { GlobalBudgetReader } from './global-budget-check.js';
import { assertAdmissionSchema, insertExperimentalReceipt } from './strict-v2-admission-schema.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-adapter-generations.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing-adapter.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from './strict-v2-attempt-migration.js';
import { canonicalJsonSha256 } from './strict-v2-canonical.js';
import { strictV2Write } from './strict-v2-connection.js';
import {
  copyStrictV2Approval,
  findStrictV2Decision,
  type StrictV2Decision,
} from './strict-v2-decisions.js';
import { appendStrictV2PrespawnEvent } from './strict-v2-prespawn-journal.js';
import { previewStrictV2 } from './strict-v2-preview.js';
import { recordStrictV2ProvenancedRefusal } from './strict-v2-refusal-provenance.js';
import { assertStrictV2VersionedSchema } from './strict-v2-versioned-schema.js';
import type { StrictV2ParentClaim } from './strict-v2-parent-claim.js';
import { recordStrictV2ParentProvenance } from './strict-v2-parent-provenance.js';
import { collectStrictV2RawHistoryWithPricing } from './strict-v2-history.js';
import {
  verifiedPrespawnPricingProposal,
  type ExperimentalPrespawnPricing,
} from './strict-v2-prespawn-pricing-proposal.js';

export type { ExperimentalPrespawnPricing } from './strict-v2-prespawn-pricing-proposal.js';

interface Inputs {
  compatibility: StrictV2Compatibility;
  validate: (
    history: StrictV2History,
    compatibility: StrictV2Compatibility,
  ) => { ok: true; spendUsd: number } | { ok: false; reason: string };
  generations: StrictV2GenerationContract;
  validateGenerations: StrictV2GenerationPolicy;
  precondition?: (db: Database.Database) => void;
  parentClaim?: StrictV2ParentClaim;
}

/** Inputs plus the caller's budget reader, which runs under the admission lock. */
type BudgetedInputs = Inputs & { readBudget: GlobalBudgetReader };

type Result =
  | { replayed: true; receipt: StrictV2Decision }
  | { replayed: false; receipt: StrictV2Decision; capability?: string };

function refuse(db: Database.Database, terms: StrictV2Decision['approval'], code: string): Result {
  return {
    replayed: false,
    receipt: recordStrictV2ProvenancedRefusal(db, {
      approval: terms,
      decision: 'rejected',
      code,
      generation: null,
      decidedAt: new Date().toISOString(),
    }),
  };
}

function existingDecision(
  db: Database.Database,
  terms: StrictV2Decision['approval'],
  contract?: StrictV2AcceptedPricingContract,
): Result | null {
  if (!findStrictV2Decision(db, terms.rootId, terms.requestId)) return null;
  const result = reconcileStrictV2AtomicDecisionInTransaction(db, terms, contract);
  if (result.status === 'conflict') throw new Error('Strict v2 approval conflict');
  if (result.status !== 'recorded') throw new Error('Strict v2 decision provenance unavailable');
  return { replayed: true, receipt: result.receipt };
}

function writeAdmission(
  db: Database.Database,
  readBudget: GlobalBudgetReader,
  terms: StrictV2Decision['approval'],
  generation: number,
  capability: string,
  retainReservation: boolean,
  parentClaim?: StrictV2ParentClaim,
  pricing?: { evidence: Readonly<Record<string, unknown>>; sha256: string },
): StrictV2Decision {
  const decidedAt = new Date().toISOString();
  const nonce = randomUUID();
  reserveExperimentalStrictV2Cap(
    db,
    terms.rootId,
    terms.approvedCapUsd,
    readStrictV2Budget(db, readBudget),
    retainReservation,
  );
  const owner = db
    .prepare(
      `UPDATE main.runs SET owner_pid = NULL, heartbeat_at = NULL
     WHERE id = ? AND parent_run_id IS NULL AND status = 'running' AND cost_cap_usd = ?`,
    )
    .run(terms.rootId, terms.approvedCapUsd);
  if (owner.changes !== 1) throw new Error('Strict v2 admission reservation conflict');
  db.prepare(
    `INSERT INTO main.strict_v2_attempts
      (root_id, generation, worker_pid, process_identity, handshake_nonce_id, state, started_at)
     VALUES (?, ?, NULL, NULL, ?, 'unbound', ?)`,
  ).run(terms.rootId, generation, nonce, decidedAt);
  const changed = db
    .prepare(
      `UPDATE main.strict_v2_roots SET active_generation = ?
     WHERE root_id = ? AND active_generation = ?`,
    )
    .run(generation, terms.rootId, generation - 1);
  if (changed.changes !== 1) throw new Error('Strict v2 generation conflict');
  db.prepare(
    `INSERT INTO main.strict_v2_spawn_capabilities
      (root_id, generation, capability_sha256, created_at) VALUES (?, ?, ?, ?)`,
  ).run(terms.rootId, generation, createHash('sha256').update(capability).digest('hex'), decidedAt);
  if (parentClaim)
    recordStrictV2ParentProvenance(
      db,
      terms.rootId,
      generation,
      terms.requestId,
      decidedAt,
      parentClaim,
    );
  if (pricing)
    recordGenerationPricingEvidence(db, {
      rootId: terms.rootId,
      generation,
      evidence: pricing.evidence,
    });
  appendAdmissionEvent(db, terms, generation, nonce, decidedAt, pricing?.sha256);
  return persistReceipt(db, terms, generation, decidedAt);
}

function appendAdmissionEvent(
  db: Database.Database,
  terms: StrictV2Decision['approval'],
  generation: number,
  nonce: string,
  decidedAt: string,
  pricingSha256?: string,
): void {
  appendStrictV2PrespawnEvent(db, {
    rootId: terms.rootId,
    generation,
    handshakeNonceId: nonce,
    operationId: `resume-admitted-v2:${canonicalJsonSha256([terms.rootId, generation])}`,
    kind: 'resume_admitted',
    arguments: {
      requestId: terms.requestId,
      previewToken: terms.previewToken,
      approvedCapUsd: terms.approvedCapUsd,
      ...(pricingSha256 === undefined ? {} : { generationPricingSha256: pricingSha256 }),
    },
    createdAt: decidedAt,
  });
}

function persistReceipt(
  db: Database.Database,
  terms: StrictV2Decision['approval'],
  generation: number,
  decidedAt: string,
): StrictV2Decision {
  const receipt: StrictV2Decision = {
    approval: terms,
    decision: 'accepted',
    code: 'accepted',
    generation,
    decidedAt,
  };
  insertExperimentalReceipt(db, receipt);
  return receipt;
}

function acceptAdmission(
  db: Database.Database,
  terms: StrictV2Decision['approval'],
  input: BudgetedInputs,
  generation: number,
  retainReservation: boolean,
  pricing?: {
    evidence: Readonly<Record<string, unknown>>;
    sha256: string;
    contract: StrictV2AcceptedPricingContract;
  },
): Result {
  const capability = randomBytes(32).toString('hex');
  try {
    const receipt = writeStrictV2AcceptedReceipt(
      db,
      terms,
      () =>
        writeAdmission(
          db,
          input.readBudget,
          terms,
          generation,
          capability,
          retainReservation,
          input.parentClaim,
          pricing,
        ),
      pricing?.contract,
    );
    if (pricing) {
      adaptExperimentalPersistedGenerationPricing(
        db,
        terms.rootId,
        input.compatibility,
        pricing.contract.pricing,
      );
    } else {
      adaptVerifiedStrictV2GenerationHistory(
        db,
        terms.rootId,
        input.compatibility,
        input.generations,
      );
    }
    return { replayed: false, receipt, capability };
  } catch (error) {
    if (!(error instanceof ExperimentalBudgetExceeded)) throw error;
    return refuse(db, terms, 'budget_exceeded');
  }
}

/**
 * Internal preparation only. Callers must independently resolve compatibility and
 * the replay policy; this function does not authenticate approval or start a worker.
 */
export function admitStrictV2Prespawn(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  input: Inputs,
  readBudget: GlobalBudgetReader,
): Result {
  return admit(db, approval, { ...input, readBudget });
}

/** Opt-in diagnostic admission only; this does not authenticate approval or start a worker. */
export function admitExperimentalPricedStrictV2Prespawn(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  input: Inputs,
  pricing: ExperimentalPrespawnPricing,
  readBudget: GlobalBudgetReader,
): Result {
  if (!pricing || typeof pricing.propose !== 'function' || !pricing.pricing)
    throw new Error('Generation pricing admission unavailable');
  return admit(db, approval, { ...input, readBudget }, pricing);
}

function admit(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  input: BudgetedInputs,
  pricing?: ExperimentalPrespawnPricing,
): Result {
  const terms = copyStrictV2Approval(approval);
  const contract = pricing && { compatibility: input.compatibility, pricing: pricing.pricing };
  return strictV2Write(db, () => {
    assertAdmissionSchema(db);
    assertPrespawnSchema(db);
    const prior = existingDecision(db, terms, contract);
    if (prior) return prior;
    checkAdmissionPrecondition(db, input.precondition);
    assertNoStartupIntent(db, terms.rootId);
    const priorPricing = pricingForHistory(db, terms.rootId, pricing);
    const preview = previewStrictV2(
      db,
      terms.rootId,
      input.compatibility,
      input.validate,
      input.readBudget,
      input.generations,
      input.validateGenerations,
      priorPricing,
    );
    if (!pricing && preview.previewToken !== terms.previewToken)
      return refuse(db, terms, 'stale_preview');
    if (!preview.replayValid || preview.lifetimeCapUsd !== terms.approvedCapUsd)
      return refuse(db, terms, 'invalid_eligibility');
    const { history, state } = priorPricing
      ? adaptExperimentalPersistedGenerationPricing(
          db,
          terms.rootId,
          input.compatibility,
          priorPricing,
        )
      : adaptVerifiedStrictV2GenerationHistory(
          db,
          terms.rootId,
          input.compatibility,
          input.generations,
        );
    const continuation = continuationFor(state);
    if (!continuation) return refuse(db, terms, 'invalid_eligibility');
    const { generation, retainReservation } = continuation;
    if (!Number.isSafeInteger(generation)) throw new Error('Strict v2 generation overflow');
    return acceptWithPricing(
      db,
      terms,
      input,
      generation,
      retainReservation,
      preview.previewToken,
      history,
      pricing,
      contract,
    );
  });
}

function assertPrespawnSchema(db: Database.Database): void {
  if (assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS) < 17)
    throw new Error('Strict v2 pre-spawn schema unavailable');
}

function pricingForHistory(
  db: Database.Database,
  rootId: string,
  pricing?: ExperimentalPrespawnPricing,
): ExperimentalPrespawnPricing['pricing'] | undefined {
  return pricing && collectStrictV2RawHistoryWithPricing(db, rootId).pricingEvidence.length > 0
    ? pricing.pricing
    : undefined;
}

function acceptWithPricing(
  db: Database.Database,
  terms: StrictV2Decision['approval'],
  input: BudgetedInputs,
  generation: number,
  retainReservation: boolean,
  basePreviewToken: string,
  history: StrictV2History,
  pricing?: ExperimentalPrespawnPricing,
  contract?: StrictV2AcceptedPricingContract,
): Result {
  if (!pricing || !contract)
    return acceptAdmission(db, terms, input, generation, retainReservation);
  const proposal = verifiedPrespawnPricingProposal(
    db,
    terms.rootId,
    generation,
    basePreviewToken,
    history,
    pricing,
  );
  if (proposal.previewToken !== terms.previewToken) return refuse(db, terms, 'stale_preview');
  return acceptAdmission(db, terms, input, generation, retainReservation, {
    evidence: proposal.evidence,
    sha256: proposal.sha256,
    contract,
  });
}

function assertNoStartupIntent(db: Database.Database, rootId: string): void {
  if (db.prepare('SELECT 1 FROM main.strict_v2_startup_intents WHERE root_id = ?').get(rootId))
    throw new Error('Strict v2 startup outcome is unresolved');
}

function continuationFor(
  state: ReturnType<typeof adaptVerifiedStrictV2GenerationHistory>['state'],
): { generation: number; retainReservation: boolean } | null {
  const previous = state.attempts.at(-1);
  const retainReservation = state.status === 'running' && previous?.state === 'abandoned';
  if (
    !previous ||
    !(
      retainReservation ||
      (state.status === 'errored' && ['drained', 'orphaned'].includes(previous.state))
    )
  )
    return null;
  return { generation: previous.generation + 1, retainReservation };
}
