import type Database from 'better-sqlite3';
import type { StrictV2Compatibility, StrictV2History } from '../types/strict-v2-history.js';
import type { StrictV2PersistedGenerationPricingContract } from '../types/strict-v2-replay-contract.js';
import { strictV2Decode } from '../types/strict-v2-canonical.js';
import { ownerPidIsProvablyDead } from './process-liveness.js';
import { assertStrictV2Transaction, strictV2Write } from './strict-v2-connection.js';
import { claimStrictV2Execution } from './strict-v2-execution-claim.js';
import { collectStrictV2RawHistoryWithPricing } from './strict-v2-history.js';
import { appendStrictV2SettlementInterruption } from './strict-v2-settlement-interruption.js';
import {
  releaseStrictV2SettlementClaim,
  validStrictV2SettlementLease,
  type StrictV2SettlementLease,
} from './strict-v2-settlement-lease.js';
import { strictV2SettlementReplay } from './strict-v2-settlement-replay.js';
import {
  strictV2SettlementAvailable,
  strictV2SettlementBaseSchemaValid,
} from './strict-v2-settlement-schema.js';

type Mode = 'direct' | 'proxy';
type RawHistory = ReturnType<typeof collectStrictV2RawHistoryWithPricing>;

function settlementCap(db: Database.Database, lease: StrictV2SettlementLease): number {
  const root = db
    .prepare(
      `SELECT run.cost_cap_usd, root.full_cap
       FROM main.runs run JOIN main.strict_v2_roots root ON root.root_id = run.id
       JOIN main.strict_v2_attempts attempt ON attempt.root_id = root.root_id
         AND attempt.generation = root.active_generation
       WHERE run.id = ? AND root.active_generation = ? AND attempt.worker_pid = ?
         AND attempt.process_identity = ? AND attempt.handshake_nonce_id = ?
         AND attempt.state = 'drained' AND attempt.ended_at IS NOT NULL
         AND attempt.ended_at != '' AND run.parent_run_id IS NULL
         AND run.status = 'running' AND run.completed_at IS NULL
         AND run.error_message IS NULL AND run.owner_pid = ?`,
    )
    .get(
      lease.rootId,
      lease.generation,
      lease.workerPid,
      lease.processIdentity,
      lease.handshakeNonceId,
      lease.workerPid,
    ) as { cost_cap_usd: number; full_cap: number } | undefined;
  if (
    !root ||
    !Number.isFinite(root.full_cap) ||
    root.full_cap <= 0 ||
    root.cost_cap_usd !== root.full_cap
  )
    throw new Error('Priced interruption lease conflict; reservation retained');
  return root.full_cap;
}

function checkPricingDates(history: StrictV2History, raw: RawHistory): void {
  const generations = new Set(raw.pricingEvidence.map((row) => row.generation));
  for (const bytes of history.journal) {
    const entry = strictV2Decode(bytes) as {
      generation: number;
      event: { type: string; bound?: { version?: string } };
    };
    if (
      generations.has(entry.generation) &&
      (entry.event.type === 'dispatch' || entry.event.type === 'cap_refusal') &&
      entry.event.bound?.version !== 'strict-dispatch-bound-v2' &&
      entry.event.bound?.version !== 'strict-dispatch-proxy-estimate-v2'
    )
      throw new Error('Priced interruption requires retained pricing dates');
  }
}

function replayInterruption(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  compatibility: StrictV2Compatibility,
  pricing: StrictV2PersistedGenerationPricingContract,
  mode: Mode,
  cap: number,
): number {
  const changes = (db.prepare('SELECT total_changes() AS count').get() as { count: number }).count;
  const raw = collectStrictV2RawHistoryWithPricing(db, lease.rootId);
  if (!raw.pricingEvidence.some((row) => row.generation === lease.generation))
    throw new Error('Priced interruption requires active generation pricing');
  const unavailable = () => {
    throw new Error('Unpriced replay unavailable');
  };
  const { children, history } = strictV2SettlementReplay(
    db,
    lease.rootId,
    { replay: unavailable, verify: unavailable },
    compatibility,
    mode,
    pricing,
  );
  if ((db.prepare('SELECT total_changes() AS count').get() as { count: number }).count !== changes)
    throw new Error('Priced interruption replay changed the database');
  if (!children.some((child) => child.status === null) || history.root.capUsd !== cap)
    throw new Error('Priced interruption requires unfinished children');
  if (
    raw.history.runs.length !== children.length + 1 ||
    children.some(
      (child) =>
        !raw.history.runs.some(
          (row) =>
            row.id === child.id &&
            row.parent_run_id === lease.rootId &&
            row.status === 'running' &&
            row.completed_at === null &&
            row.error_message === null,
        ),
    )
  )
    throw new Error('Priced interruption child conflict');
  checkPricingDates(history, raw);
  return history.root.spendUsd;
}

function publishInterruption(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  cap: number,
  claim: { assertHeld(): void },
): void {
  const endedAt = new Date().toISOString();
  appendStrictV2SettlementInterruption(db, lease, endedAt);
  claim.assertHeld();
  if (!ownerPidIsProvablyDead(lease.workerPid))
    throw new Error('Priced interruption owner unavailable');
  const updated = db
    .prepare(
      `UPDATE main.runs SET status = 'errored', completed_at = ?, error_message = NULL
       WHERE id = ? AND parent_run_id IS NULL AND status = 'running'
         AND completed_at IS NULL AND error_message IS NULL AND owner_pid = ?
         AND cost_cap_usd = ?`,
    )
    .run(endedAt, lease.rootId, lease.workerPid, cap);
  if (updated.changes !== 1) throw new Error('Priced interruption root conflict');
}

export function settlePricedInterruptionInTransaction(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  compatibility: StrictV2Compatibility,
  pricing: StrictV2PersistedGenerationPricingContract,
  mode: Mode,
  claim: { assertHeld(): void },
): { status: 'errored'; spendUsd: number } {
  assertStrictV2Transaction(db);
  claim.assertHeld();
  const cap = settlementCap(db, lease);
  const spendUsd = replayInterruption(db, lease, compatibility, pricing, mode, cap);
  publishInterruption(db, lease, cap, claim);
  return { status: 'errored', spendUsd };
}

/**
 * Experimental only. The caller must independently supervise the exact worker, observe
 * its exit, and establish exclusive child-owned dispatch and transport drain. The claim,
 * PID and supplied trusted replay callbacks do not establish durable authority or remote
 * billing cessation. Failed checks retain the reservation.
 */
export function settleExperimentalStrictV2PricedInterruption(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  compatibility: StrictV2Compatibility,
  pricing: StrictV2PersistedGenerationPricingContract,
  mode: Mode,
): { status: 'errored'; spendUsd: number } {
  lease = { ...lease };
  compatibility = structuredClone(compatibility);
  if (
    !validStrictV2SettlementLease(db, lease, strictV2SettlementReplay, true) ||
    (mode !== 'direct' && mode !== 'proxy') ||
    !pricing ||
    typeof pricing.validateEvidence !== 'function' ||
    typeof pricing.verify !== 'function'
  )
    throw new Error('Priced interruption unavailable; reservation retained');
  const claim = claimStrictV2Execution(db, lease.rootId);
  let result: { status: 'errored'; spendUsd: number } | undefined;
  let failure: unknown;
  try {
    result = strictV2Write(db, () => {
      claim.assertHeld();
      if (
        !ownerPidIsProvablyDead(lease.workerPid) ||
        !strictV2SettlementBaseSchemaValid(db) ||
        !strictV2SettlementAvailable(db, lease.rootId)
      )
        throw new Error('Priced interruption unavailable; reservation retained');
      return settlePricedInterruptionInTransaction(db, lease, compatibility, pricing, mode, claim);
    });
  } catch (error) {
    failure = error;
  }
  failure = releaseStrictV2SettlementClaim(claim, result !== undefined, failure);
  if (result) return result;
  throw failure;
}
