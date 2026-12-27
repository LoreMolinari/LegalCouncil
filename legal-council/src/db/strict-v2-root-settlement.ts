import type Database from 'better-sqlite3';
import type {
  StrictV2Compatibility,
  StrictV2History,
  StrictV2Snapshot,
} from '../types/strict-v2-history.js';
import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';
import { adaptVerifiedStrictV2History } from './strict-v2-adapter-validated.js';
import { strictV2Write } from './strict-v2-connection.js';
import { claimStrictV2Execution } from './strict-v2-execution-claim.js';
import { ownerPidIsProvablyDead } from './process-liveness.js';
import {
  strictV2SettlementReplay,
  type StrictV2SettlementChild,
} from './strict-v2-settlement-replay.js';
import { appendStrictV2SettlementInterruption } from './strict-v2-settlement-interruption.js';
import type { StrictV2GenerationContract } from '../types/strict-v2-replay-contract.js';
import {
  insertStrictV2FinalSettlement,
  strictV2StopMessage,
  type StrictV2StopReason,
} from './strict-v2-final-settlement.js';
import {
  strictV2SettlementAvailable,
  strictV2SettlementBaseSchemaValid,
} from './strict-v2-settlement-schema.js';
import {
  releaseStrictV2SettlementClaim,
  validStrictV2SettlementLease,
  validStrictV2SettlementRoot,
  type StrictV2SettlementLease,
} from './strict-v2-settlement-lease.js';

type TerminalValidation =
  { ok: true; historySha256: string; spendUsd: number } | { ok: false; reason: string };

function validateWithoutWrites(
  db: Database.Database,
  history: StrictV2History,
  validate: (history: StrictV2History) => TerminalValidation,
): TerminalValidation {
  const before = db.prepare('SELECT total_changes() AS changes').get() as { changes: number };
  const result = validate(structuredClone(history));
  const after = db.prepare('SELECT total_changes() AS changes').get() as { changes: number };
  if (after.changes !== before.changes)
    throw new Error('Strict v2 settlement validator changed the database');
  return result;
}

/**
 * Recheck the complete exited-child lease and terminal replay in one immediate transaction.
 * This is a precondition for a future settlement, not authorization to release a cap:
 * the caller's identity and validator are not authenticated and dispatch exclusivity is unproven.
 */
export function checkStrictV2SettlementLease(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  validate: (history: StrictV2History) => TerminalValidation,
): boolean {
  if (!validStrictV2SettlementLease(db, lease, validate, false)) return false;
  try {
    return strictV2Write(db, () => {
      const row = db
        .prepare(
          `SELECT 1 FROM main.strict_v2_roots root
           JOIN main.strict_v2_attempts attempt ON attempt.root_id = root.root_id
             AND attempt.generation = root.active_generation
           WHERE root.root_id = ? AND root.active_generation = ? AND attempt.worker_pid = ?
             AND attempt.process_identity = ? AND attempt.handshake_nonce_id = ?`,
        )
        .get(
          lease.rootId,
          lease.generation,
          lease.workerPid,
          lease.processIdentity,
          lease.handshakeNonceId,
        );
      return !!row && inspectTerminalEvidence(db, lease.rootId, validate).replayValid;
    });
  } catch {
    return false;
  }
}

/**
 * Diagnostic evidence only. The supplied semantic validator is not authenticated,
 * a mock snapshot does not establish transport isolation, and a drain is an assertion.
 * This result never authorizes settlement, dispatch, or production launch.
 */
export function inspectStrictV2MockTerminalEvidence(
  db: Database.Database,
  rootId: string,
  validate: (history: StrictV2History) => TerminalValidation,
): { replayValid: boolean; reservationRetained: true } {
  const invalid = { replayValid: false, reservationRetained: true } as const;
  if (!validStrictV2SettlementRoot(rootId, validate, db)) return invalid;
  try {
    return db.transaction(() => inspectTerminalEvidence(db, rootId, validate)).deferred();
  } catch {
    return invalid;
  }
}

function validTerminalChildren(history: StrictV2History): boolean {
  return (
    history.children.length > 0 &&
    !history.children.some((child) => {
      const checkpoint = strictV2Decode(child.checkpoint) as {
        terminal?: { status?: unknown } | null;
      };
      return (
        !child.terminal ||
        !checkpoint.terminal ||
        !['completed', 'stopped', 'stopped_at_cap'].includes(String(checkpoint.terminal.status))
      );
    }) &&
    !history.calls.some((call) => call.state !== 'committed') &&
    !history.costs.some((cost) => cost.costUsd !== 0)
  );
}

function inspectTerminalEvidence(
  db: Database.Database,
  rootId: string,
  validate: (history: StrictV2History) => TerminalValidation,
): { replayValid: boolean; reservationRetained: true } {
  const invalid = { replayValid: false, reservationRetained: true } as const;
  if (!strictV2SettlementBaseSchemaValid(db)) return invalid;
  const history = adaptVerifiedStrictV2History(db, rootId);
  const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
  const root = db
    .prepare(
      `SELECT run.status, run.parent_run_id, run.owner_pid, run.cost_cap_usd,
                  run.completed_at,
                  attempt.worker_pid, attempt.state, attempt.ended_at
           FROM main.runs run JOIN main.strict_v2_roots root ON root.root_id = run.id
           JOIN main.strict_v2_attempts attempt ON attempt.root_id = root.root_id
             AND attempt.generation = root.active_generation
           WHERE run.id = ?`,
    )
    .get(rootId) as Record<string, unknown> | undefined;
  const provider = snapshot.run.provider;
  if (
    !root ||
    root.status !== 'running' ||
    root.parent_run_id !== null ||
    root.owner_pid !== root.worker_pid ||
    root.cost_cap_usd !== history.root.capUsd ||
    root.completed_at !== null ||
    root.state !== 'drained' ||
    typeof root.ended_at !== 'string' ||
    !root.ended_at ||
    provider.provider !== 'mock' ||
    provider.model !== 'mock' ||
    provider.baseUrl !== '' ||
    provider.credentialScope !== '' ||
    strictV2Encode(provider.extraBody).json !== '{}' ||
    snapshot.pricing.inputUsdPerMillion !== 0 ||
    snapshot.pricing.outputUsdPerMillion !== 0 ||
    strictV2Encode(snapshot.run.pricing).json !== strictV2Encode(snapshot.pricing).json ||
    history.root.spendUsd !== 0
  )
    return invalid;
  if (!validTerminalChildren(history)) return invalid;
  const result = validateWithoutWrites(db, history, validate);
  return result?.ok === true &&
    result.spendUsd === history.root.spendUsd &&
    result.historySha256 === strictV2Encode(history.journal).sha256
    ? { replayValid: true, reservationRetained: true as const }
    : invalid;
}

/**
 * Root settlement is unavailable until terminal replay and a fenced transport-drain
 * protocol can authorize releasing the running root's full budget reservation.
 */
export function settleStrictV2Root(_db: Database.Database, _rootId: string): never {
  throw new Error('Strict v2 root settlement is unsupported; reservation retained');
}

type SettlementStatus = 'completed' | 'stopped' | 'stopped_at_cap' | 'errored';
type SettlementResult = { status: SettlementStatus; spendUsd: number };

function settlementCap(db: Database.Database, lease: StrictV2SettlementLease): number {
  const row = db
    .prepare(
      `SELECT run.status, run.parent_run_id, run.owner_pid, run.cost_cap_usd,
              run.completed_at, run.error_message, root.full_cap,
              attempt.state, attempt.ended_at
       FROM main.runs run JOIN main.strict_v2_roots root ON root.root_id = run.id
       JOIN main.strict_v2_attempts attempt ON attempt.root_id = root.root_id
         AND attempt.generation = root.active_generation
       WHERE run.id = ? AND root.active_generation = ? AND attempt.worker_pid = ?
         AND attempt.process_identity = ? AND attempt.handshake_nonce_id = ?`,
    )
    .get(
      lease.rootId,
      lease.generation,
      lease.workerPid,
      lease.processIdentity,
      lease.handshakeNonceId,
    ) as Record<string, unknown> | undefined;
  if (
    !row ||
    row.status !== 'running' ||
    row.parent_run_id !== null ||
    row.owner_pid !== lease.workerPid ||
    row.completed_at !== null ||
    row.error_message !== null ||
    row.state !== 'drained' ||
    typeof row.ended_at !== 'string' ||
    !row.ended_at ||
    typeof row.full_cap !== 'number' ||
    !Number.isFinite(row.full_cap) ||
    row.full_cap <= 0 ||
    row.cost_cap_usd !== row.full_cap
  )
    throw new Error('Strict v2 settlement lease conflict; reservation retained');
  return row.full_cap;
}

function settlementChildren(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  replay: StrictV2GenerationContract,
  compatibility: StrictV2Compatibility,
  mode: 'mock' | 'direct' | 'proxy',
): ReturnType<typeof strictV2SettlementReplay> {
  const changes = (db.prepare('SELECT total_changes() AS count').get() as { count: number }).count;
  const children = strictV2SettlementReplay(db, lease.rootId, replay, compatibility, mode);
  if ((db.prepare('SELECT total_changes() AS count').get() as { count: number }).count !== changes)
    throw new Error('Strict v2 settlement replay changed the database');
  return children;
}

function checkSettlementChildren(
  db: Database.Database,
  rootId: string,
  children: StrictV2SettlementChild[],
): void {
  for (const child of children) {
    const row = db
      .prepare(
        `SELECT 1 FROM main.runs WHERE id = ? AND parent_run_id = ? AND status = 'running'
         AND completed_at IS NULL AND error_message IS NULL`,
      )
      .get(child.id, rootId);
    if (!row) throw new Error('Strict v2 child settlement conflict');
  }
}

function settlementStatus(children: StrictV2SettlementChild[]): SettlementStatus {
  return children.some((child) => child.status === null)
    ? 'errored'
    : children.some((child) => child.status === 'stopped_at_cap')
      ? 'stopped_at_cap'
      : children.some((child) => child.status === 'stopped')
        ? 'stopped'
        : 'completed';
}

function publishSettlementChildren(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  children: StrictV2SettlementChild[],
  status: SettlementStatus,
  endedAt: string,
): void {
  if (status === 'errored') {
    appendStrictV2SettlementInterruption(db, lease, endedAt);
  } else {
    for (const child of children) {
      const updated = db
        .prepare(
          `UPDATE main.runs SET status = ?, completed_at = ?, error_message = NULL
           WHERE id = ? AND parent_run_id = ? AND status = 'running'
             AND completed_at IS NULL AND error_message IS NULL`,
        )
        .run(child.status, endedAt, child.id, lease.rootId);
      if (updated.changes !== 1) throw new Error('Strict v2 child settlement conflict');
    }
  }
}

function publishSettlementRoot(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  status: SettlementStatus,
  endedAt: string,
  cap: number,
  stopReason: StrictV2StopReason,
): void {
  const message = strictV2StopMessage(status, stopReason);
  const updated = db
    .prepare(
      `UPDATE main.runs SET status = ?, completed_at = ?, error_message = ?
       WHERE id = ? AND parent_run_id IS NULL AND status = 'running'
         AND completed_at IS NULL AND owner_pid = ? AND cost_cap_usd = ?`,
    )
    .run(status, endedAt, message, lease.rootId, lease.workerPid, cap);
  if (updated.changes !== 1) throw new Error('Strict v2 root settlement conflict');
}

/**
 * Experimental offline-mock settlement. The caller must supply the actual trusted engine
 * generation replay contract; arbitrary callbacks can forge replay and must not be exposed
 * to untrusted input. The caller must have supervised the exact worker,
 * isolated all dispatch in that process, and prevented delegated or noncooperating dispatch.
 * PID absence and the cooperative sidecar lock do not prove these assumptions. An unknown,
 * live, or reused PID, lost claim, invalid replay, or uncertain storage retains the cap.
 * A clean interruption becomes errored with an atomic journal event; resume still requires
 * fresh admission and a full-cap reservation. This does not authorize launch or resume.
 */
export function settleStrictV2OfflineMock(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  replay: StrictV2GenerationContract,
): SettlementResult {
  return settleStrictV2WithReplay(db, lease, replay, '', 'mock');
}

function settleConfigured(mode: 'direct' | 'proxy') {
  return (
    db: Database.Database,
    lease: StrictV2SettlementLease,
    replay: StrictV2GenerationContract,
    credentialScope: string,
    stopReason: StrictV2StopReason = null,
  ): SettlementResult => {
    if (typeof credentialScope !== 'string' || !credentialScope || credentialScope.length > 512)
      throw new Error('Strict v2 settlement unavailable; reservation retained');
    return settleStrictV2WithReplay(db, lease, replay, credentialScope, mode, stopReason);
  };
}

/** Requires independently consumed clean-exit authorization and exclusive child-owned dispatch. */
export const settleStrictV2ConfiguredDirect = settleConfigured('direct');

/** Requires the same independently authorized clean exit and drain as direct settlement. */
export const settleStrictV2ConfiguredProxy = settleConfigured('proxy');

function settleStrictV2WithReplay(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  replay: StrictV2GenerationContract,
  credentialScope: string,
  mode: 'mock' | 'direct' | 'proxy',
  stopReason: StrictV2StopReason = null,
): SettlementResult {
  lease = { ...lease };
  if (!validStrictV2SettlementLease(db, lease, strictV2SettlementReplay, true))
    throw new Error('Strict v2 settlement unavailable; reservation retained');

  const claim = claimStrictV2Execution(db, lease.rootId);
  let result: SettlementResult | undefined;
  let failure: unknown;
  try {
    result = strictV2Write(db, () => {
      claim.assertHeld();
      if (
        !ownerPidIsProvablyDead(lease.workerPid) ||
        !strictV2SettlementBaseSchemaValid(db) ||
        !strictV2SettlementAvailable(db, lease.rootId)
      )
        throw new Error('Strict v2 settlement unavailable; reservation retained');
      const cap = settlementCap(db, lease);
      const { children, history } = settlementChildren(
        db,
        lease,
        replay,
        {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope,
        },
        mode,
      );
      const endedAt = new Date().toISOString();
      checkSettlementChildren(db, lease.rootId, children);
      const status = settlementStatus(children);
      if (mode !== 'mock' && status === 'errored')
        throw new Error(
          'Strict v2 configured settlement requires terminal children; reservation retained',
        );
      if (status !== 'errored')
        insertStrictV2FinalSettlement(db, lease, history, children, status, endedAt);
      publishSettlementChildren(db, lease, children, status, endedAt);
      claim.assertHeld();
      if (!ownerPidIsProvablyDead(lease.workerPid))
        throw new Error('Strict v2 settlement owner unavailable');
      publishSettlementRoot(db, lease, status, endedAt, cap, stopReason);
      return { status, spendUsd: history.root.spendUsd };
    });
  } catch (error) {
    failure = error;
  }
  failure = releaseStrictV2SettlementClaim(claim, result !== undefined, failure);
  if (result) return result;
  throw failure;
}
