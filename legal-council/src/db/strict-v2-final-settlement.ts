import type Database from 'better-sqlite3';
import type { StrictV2History } from '../types/strict-v2-history.js';
import type { StrictV2GenerationContract } from '../types/strict-v2-replay-contract.js';
import type {
  StrictV2FinalSettlementReceipt,
  StrictV2FinalSettlementValidator,
  StrictV2FinalStatus,
} from '../types/strict-v2-settlement.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { adaptStrictV2GenerationRawHistory } from './strict-v2-adapter-generations.js';
import { decodeBlob } from './strict-v2-adapter-decode.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';
import {
  collectStrictV2RawHistory,
  collectStrictV2RawHistoryWithPricing,
} from './strict-v2-history.js';
import {
  strictV2SettlementBaseSchemaValid,
  strictV2SettlementSchemaValid,
} from './strict-v2-settlement-schema.js';
import type { StrictV2SettlementChild } from './strict-v2-settlement-replay.js';

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: '',
};

type Lease = {
  rootId: string;
  generation: number;
  workerPid: number;
  processIdentity: string;
  handshakeNonceId: string;
};

/**
 * The only message a settled strict v2 root may carry: a `stopped` root whose worker stopped on its
 * own because a request could not be priced. A fixed text, so no provider or case data is stored.
 */
export const STRICT_V2_UNPRICED_STOP_MESSAGE =
  'Stopped before a provider call that could not be priced: its input exceeds the frozen ' +
  'input-token limit or the pricing window has ended. Nothing was sent for it and the ' +
  'reservation was released.';

/**
 * Why a worker that was not asked to stop ended `stopped`. The supervisor supplies it; settlement
 * stores the fixed message only when the verified outcome is `stopped`.
 */
export type StrictV2StopReason = 'unpriced' | null;

export function strictV2StopMessage(status: string, reason: StrictV2StopReason): string | null {
  return status === 'stopped' && reason === 'unpriced' ? STRICT_V2_UNPRICED_STOP_MESSAGE : null;
}

/** Older builds stored no message on any settled root; both forms stay valid. */
function validRootMessage(message: unknown, status: StrictV2FinalStatus): boolean {
  return message === null || (status === 'stopped' && message === STRICT_V2_UNPRICED_STOP_MESSAGE);
}

function fail(): never {
  throw new Error('Invalid strict v2 final settlement receipt');
}

export function insertStrictV2FinalSettlement(
  db: Database.Database,
  lease: Lease,
  history: StrictV2History,
  children: StrictV2SettlementChild[],
  status: StrictV2FinalStatus,
  completedAt: string,
): void {
  assertStrictV2Transaction(db);
  const finalChildren = children.map((child) => {
    if (child.status === null) return fail();
    return { id: child.id, status: child.status };
  });
  finalChildren.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const receipt: StrictV2FinalSettlementReceipt = {
    version: 1,
    ...lease,
    rootRevision: history.root.revision,
    historySha256: strictV2Encode(history).sha256,
    capUsd: history.root.capUsd,
    spendUsd: history.root.spendUsd,
    status,
    children: finalChildren,
    completedAt,
  };
  const encoded = strictV2Encode(receipt);
  db.prepare(
    'INSERT INTO main.strict_v2_final_settlements (root_id, generation, receipt_bytes, receipt_sha256) VALUES (?, ?, ?, ?)',
  ).run(lease.rootId, lease.generation, Buffer.from(encoded.json), encoded.sha256);
}

export function checkStrictV2SettlementProjection(
  raw: ReturnType<typeof collectStrictV2RawHistory>,
  receipt: Omit<StrictV2FinalSettlementReceipt, 'version'>,
): void {
  const root = raw.runs.find((row) => row.id === receipt.rootId);
  const metadata = raw.roots[0];
  const attempt = raw.attempts.find((row) => row.generation === receipt.generation);
  if (
    !root ||
    raw.roots.length !== 1 ||
    metadata?.root_id !== receipt.rootId ||
    metadata.root_revision !== receipt.rootRevision ||
    metadata.active_generation !== receipt.generation ||
    metadata.full_cap !== receipt.capUsd ||
    root.status !== receipt.status ||
    root.parent_run_id !== null ||
    root.owner_pid !== receipt.workerPid ||
    root.cost_cap_usd !== receipt.capUsd ||
    root.completed_at !== receipt.completedAt ||
    !validRootMessage(root.error_message, receipt.status) ||
    !attempt ||
    attempt.root_id !== receipt.rootId ||
    attempt.worker_pid !== receipt.workerPid ||
    attempt.process_identity !== receipt.processIdentity ||
    attempt.handshake_nonce_id !== receipt.handshakeNonceId ||
    attempt.state !== 'drained' ||
    typeof attempt.ended_at !== 'string' ||
    !attempt.ended_at ||
    !Array.isArray(receipt.children) ||
    raw.runs.length !== receipt.children.length + 1 ||
    receipt.children.some((child) => {
      const row = raw.runs.find((run) => run.id === child.id);
      return (
        !row ||
        row.parent_run_id !== receipt.rootId ||
        row.status !== child.status ||
        row.completed_at !== receipt.completedAt ||
        row.error_message !== null
      );
    })
  )
    fail();
}

export function readStrictV2SettlementReceipt<
  T extends { rootId: string; generation: number } = StrictV2FinalSettlementReceipt,
>(db: Database.Database, rootId: string): T {
  if (!strictV2SettlementBaseSchemaValid(db) || !strictV2SettlementSchemaValid(db)) return fail();
  const row = db
    .prepare(
      'SELECT generation, receipt_bytes, receipt_sha256 FROM main.strict_v2_final_settlements WHERE root_id = ?',
    )
    .get(rootId) as
    { generation: number; receipt_bytes: Buffer; receipt_sha256: string } | undefined;
  if (!row) return fail();
  const receipt = decodeBlob(row.receipt_bytes, row.receipt_sha256) as T;
  if (!receipt || receipt.rootId !== rootId || receipt.generation !== row.generation) return fail();
  return receipt;
}

/**
 * Verify one committed final receipt and its projections in an owned SQLite snapshot.
 * Both callbacks are trusted synchronous engine contracts, not authorization or provenance proof.
 */
export function readVerifiedStrictV2FinalSettlement(
  db: Database.Database,
  rootId: string,
  generations: StrictV2GenerationContract,
  validate: StrictV2FinalSettlementValidator,
  credentialScope = '',
): StrictV2FinalSettlementReceipt {
  if (db.inTransaction) throw new Error('Strict v2 settlement verification cannot nest');
  const read = () => {
    const binding = { ...compatibility, credentialScope };
    const receipt = readStrictV2SettlementReceipt(db, rootId);
    if (receipt.version !== 1) return fail();
    const { history: raw, pricingEvidence } = collectStrictV2RawHistoryWithPricing(db, rootId);
    if (pricingEvidence.length !== 0) return fail();
    checkStrictV2SettlementProjection(raw, receipt);
    const replayRaw = {
      ...raw,
      runs: raw.runs.map((row) => (row.id === rootId ? { ...row, status: 'running' } : row)),
    };
    const before = (db.prepare('SELECT total_changes() AS count').get() as { count: number }).count;
    const { history } = adaptStrictV2GenerationRawHistory(replayRaw, rootId, binding, generations);
    const validated = validate(structuredClone({ history, receipt }), structuredClone(binding));
    const after = (db.prepare('SELECT total_changes() AS count').get() as { count: number }).count;
    if (before !== after || strictV2Encode(validated).json !== strictV2Encode(receipt).json)
      return fail();
    return structuredClone(receipt);
  };
  return db.transaction(read).deferred();
}
