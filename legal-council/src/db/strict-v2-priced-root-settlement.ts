import type Database from 'better-sqlite3';
import type { StrictV2Compatibility } from '../types/strict-v2-history.js';
import type {
  StrictV2PersistedGenerationPricingContract,
  StrictV2VerifiedGenerationPricing,
} from '../types/strict-v2-replay-contract.js';
import type { StrictV2PricedFinalSettlementReceipt } from '../types/strict-v2-settlement.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { strictV2PricingEvidenceCommitment } from '../types/strict-v2-pricing-commitment.js';
import { ownerPidIsProvablyDead } from './process-liveness.js';
import { strictV2Write } from './strict-v2-connection.js';
import { claimStrictV2Execution } from './strict-v2-execution-claim.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing-adapter.js';
import { collectStrictV2RawHistoryWithPricing } from './strict-v2-history.js';
import { insertExperimentalStrictV2PricedSettlement } from './strict-v2-priced-settlement.js';
import { settlePricedInterruptionInTransaction } from './strict-v2-priced-interruption-settlement.js';
import { strictV2SettlementDurableCommitment } from './strict-v2-settlement-durable-commitment.js';
import {
  strictV2SettlementAvailable,
  strictV2SettlementBaseSchemaValid,
} from './strict-v2-settlement-schema.js';
import {
  releaseStrictV2SettlementClaim,
  validStrictV2SettlementLease,
  type StrictV2SettlementLease,
} from './strict-v2-settlement-lease.js';

type PricedValidator = (
  input: {
    history: ReturnType<typeof adaptExperimentalPersistedGenerationPricing>['history'];
    receipt: StrictV2PricedFinalSettlementReceipt;
  },
  compatibility: StrictV2Compatibility,
  pricing: StrictV2VerifiedGenerationPricing,
) => StrictV2PricedFinalSettlementReceipt;

function createPricedReceipt(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  compatibility: StrictV2Compatibility,
  contract: StrictV2PersistedGenerationPricingContract,
): StrictV2PricedFinalSettlementReceipt {
  const before = (db.prepare('SELECT total_changes() AS count').get() as { count: number }).count;
  const { history, state, records, markers } = adaptExperimentalPersistedGenerationPricing(
    db,
    lease.rootId,
    compatibility,
    contract,
  );
  if ((db.prepare('SELECT total_changes() AS count').get() as { count: number }).count !== before)
    throw new Error('Priced settlement replay changed the database');
  const children = [...state.children.values()].map((child) => {
    const status = child.terminal?.status;
    if (status !== 'completed' && status !== 'stopped' && status !== 'stopped_at_cap')
      throw new Error('Priced settlement requires terminal children');
    return { id: child.childId, status };
  });
  children.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  if (!children.length) throw new Error('Priced settlement requires terminal children');
  const status = children.some((child) => child.status === 'stopped_at_cap')
    ? 'stopped_at_cap'
    : children.some((child) => child.status === 'stopped')
      ? 'stopped'
      : 'completed';
  return {
    version: 2,
    ...lease,
    rootRevision: history.root.revision,
    historySha256: strictV2Encode(history).sha256,
    pricingEvidenceSha256: strictV2PricingEvidenceCommitment(records, markers),
    durableEvidenceSha256: strictV2SettlementDurableCommitment(
      collectStrictV2RawHistoryWithPricing(db, lease.rootId),
    ),
    capUsd: history.root.capUsd,
    spendUsd: history.root.spendUsd,
    status,
    children,
    completedAt: new Date().toISOString(),
  };
}

function publishPricedChildren(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  receipt: StrictV2PricedFinalSettlementReceipt,
): void {
  for (const child of receipt.children) {
    const updated = db
      .prepare(
        `UPDATE main.runs SET status = ?, completed_at = ?, error_message = NULL
         WHERE id = ? AND parent_run_id = ? AND status = 'running'
           AND completed_at IS NULL AND error_message IS NULL`,
      )
      .run(child.status, receipt.completedAt, child.id, lease.rootId);
    if (updated.changes !== 1) throw new Error('Priced settlement child conflict');
  }
}

function publishPricedRoot(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  receipt: StrictV2PricedFinalSettlementReceipt,
  claim: { assertHeld(): void },
): void {
  claim.assertHeld();
  if (!ownerPidIsProvablyDead(lease.workerPid))
    throw new Error('Priced settlement owner unavailable; reservation retained');
  const updated = db
    .prepare(
      `UPDATE main.runs SET status = ?, completed_at = ?, error_message = NULL
       WHERE id = ? AND parent_run_id IS NULL AND status = 'running'
         AND completed_at IS NULL AND error_message IS NULL AND owner_pid = ? AND cost_cap_usd = ?`,
    )
    .run(receipt.status, receipt.completedAt, lease.rootId, lease.workerPid, receipt.capUsd);
  if (updated.changes !== 1) throw new Error('Priced settlement root conflict');
}

/**
 * Experimental only: the caller must supply trusted, synchronous replay and receipt
 * validators, independently supervise the exact worker and establish exclusive dispatch
 * and transport drain. PID absence, the drain marker and cooperative claim do not prove
 * those assumptions or remote billing cessation. Never expose these callbacks as authority.
 */
export function settleExperimentalStrictV2PricedRoot(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  compatibility: StrictV2Compatibility,
  contract: StrictV2PersistedGenerationPricingContract,
  validate: PricedValidator,
): StrictV2PricedFinalSettlementReceipt {
  lease = { ...lease };
  compatibility = structuredClone(compatibility);
  if (
    !validStrictV2SettlementLease(db, lease, validate, true) ||
    !contract ||
    typeof contract.validateEvidence !== 'function' ||
    typeof contract.verify !== 'function'
  )
    throw new Error('Priced settlement unavailable; reservation retained');
  const claim = claimStrictV2Execution(db, lease.rootId);
  let result: StrictV2PricedFinalSettlementReceipt | undefined;
  let failure: unknown;
  try {
    result = strictV2Write(db, () => {
      claim.assertHeld();
      if (!ownerPidIsProvablyDead(lease.workerPid))
        throw new Error('Priced settlement owner unavailable; reservation retained');
      const receipt = createPricedReceipt(db, lease, compatibility, contract);
      insertExperimentalStrictV2PricedSettlement(db, receipt, compatibility, contract, validate);
      publishPricedChildren(db, lease, receipt);
      publishPricedRoot(db, lease, receipt, claim);
      return receipt;
    });
  } catch (error) {
    failure = error;
  }
  failure = releaseStrictV2SettlementClaim(claim, result !== undefined, failure);
  if (result) return result;
  throw failure;
}

/**
 * Internal supervised path: choose the outcome from verified history while holding
 * one claim and transaction. The caller must independently observe the exact
 * child's clean exit and establish exclusive dispatch and transport drain.
 */
export function settleExperimentalStrictV2PricedOutcome(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  compatibility: StrictV2Compatibility,
  contract: StrictV2PersistedGenerationPricingContract,
  validate: PricedValidator,
): { status: 'completed' | 'stopped' | 'stopped_at_cap' | 'errored'; spendUsd: number } {
  lease = { ...lease };
  compatibility = structuredClone(compatibility);
  if (
    !validStrictV2SettlementLease(db, lease, validate, true) ||
    !contract ||
    typeof contract.validateEvidence !== 'function' ||
    typeof contract.verify !== 'function'
  )
    throw new Error('Priced settlement unavailable; reservation retained');
  const claim = claimStrictV2Execution(db, lease.rootId);
  let result: ReturnType<typeof settleExperimentalStrictV2PricedOutcome> | undefined;
  let failure: unknown;
  try {
    result = strictV2Write(db, () =>
      selectPricedOutcome(db, lease, compatibility, contract, validate, claim),
    );
  } catch (error) {
    failure = error;
  }
  failure = releaseStrictV2SettlementClaim(claim, result !== undefined, failure);
  if (result) return result;
  throw failure;
}

function selectPricedOutcome(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  compatibility: StrictV2Compatibility,
  contract: StrictV2PersistedGenerationPricingContract,
  validate: PricedValidator,
  claim: { assertHeld(): void },
): ReturnType<typeof settleExperimentalStrictV2PricedOutcome> {
  claim.assertHeld();
  if (
    !ownerPidIsProvablyDead(lease.workerPid) ||
    !strictV2SettlementBaseSchemaValid(db) ||
    !strictV2SettlementAvailable(db, lease.rootId)
  )
    throw new Error('Priced settlement unavailable; reservation retained');
  const before = (db.prepare('SELECT total_changes() AS count').get() as { count: number }).count;
  const { state } = adaptExperimentalPersistedGenerationPricing(
    db,
    lease.rootId,
    compatibility,
    contract,
  );
  if ((db.prepare('SELECT total_changes() AS count').get() as { count: number }).count !== before)
    throw new Error('Priced settlement replay changed the database');
  if ([...state.children.values()].some((child) => child.terminal === null)) {
    const provider = state.snapshot.run.provider.provider;
    if (provider !== 'litellm' && provider !== 'openai' && provider !== 'anthropic')
      throw new Error('Priced settlement provider unavailable');
    return settlePricedInterruptionInTransaction(
      db,
      lease,
      compatibility,
      contract,
      provider === 'litellm' ? 'proxy' : 'direct',
      claim,
    );
  }
  const receipt = createPricedReceipt(db, lease, compatibility, contract);
  insertExperimentalStrictV2PricedSettlement(db, receipt, compatibility, contract, validate);
  publishPricedChildren(db, lease, receipt);
  publishPricedRoot(db, lease, receipt, claim);
  return { status: receipt.status, spendUsd: receipt.spendUsd };
}
