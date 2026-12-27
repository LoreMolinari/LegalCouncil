import type Database from 'better-sqlite3';
import type { StrictV2Compatibility, StrictV2History } from '../types/strict-v2-history.js';
import type {
  StrictV2PersistedGenerationPricingContract,
  StrictV2VerifiedGenerationPricing,
} from '../types/strict-v2-replay-contract.js';
import type { StrictV2PricedFinalSettlementReceipt } from '../types/strict-v2-settlement.js';
import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';
import { strictV2PricingEvidenceCommitment } from '../types/strict-v2-pricing-commitment.js';
import { strictV2SettlementDurableCommitment } from './strict-v2-settlement-durable-commitment.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';
import { adaptExperimentalRawGenerationPricing } from './strict-v2-experimental-pricing-adapter.js';
import { collectStrictV2RawHistoryWithPricing } from './strict-v2-history.js';
import {
  checkStrictV2SettlementProjection,
  readStrictV2SettlementReceipt,
} from './strict-v2-final-settlement.js';
import {
  strictV2SettlementAvailable,
  strictV2SettlementBaseSchemaValid,
} from './strict-v2-settlement-schema.js';

type PricedValidator = (
  input: { history: StrictV2History; receipt: StrictV2PricedFinalSettlementReceipt },
  compatibility: StrictV2Compatibility,
  pricing: StrictV2VerifiedGenerationPricing,
) => StrictV2PricedFinalSettlementReceipt;

function rejectLegacyPricingDates(
  history: StrictV2History,
  pricing: StrictV2VerifiedGenerationPricing,
): void {
  const generations = new Set(pricing.records.map((record) => record.generation));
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
      throw new Error('Legacy pricing dates unavailable for settlement');
  }
}

function checkLease(
  raw: ReturnType<typeof collectStrictV2RawHistoryWithPricing>,
  rootId: string,
  receipt: StrictV2PricedFinalSettlementReceipt,
  terminal: boolean,
): void {
  const root = raw.history.roots[0];
  const run = raw.history.runs.find((row) => row.id === rootId);
  const attempt = raw.history.attempts.find((row) => row.generation === receipt.generation);
  if (
    raw.history.roots.length !== 1 ||
    root?.root_id !== rootId ||
    root.active_generation !== receipt.generation ||
    !attempt ||
    attempt.root_id !== rootId ||
    attempt.worker_pid !== receipt.workerPid ||
    attempt.process_identity !== receipt.processIdentity ||
    attempt.handshake_nonce_id !== receipt.handshakeNonceId ||
    attempt.state !== 'drained' ||
    typeof attempt.ended_at !== 'string' ||
    !attempt.ended_at ||
    !run ||
    run.parent_run_id !== null ||
    run.owner_pid !== receipt.workerPid ||
    run.cost_cap_usd !== receipt.capUsd ||
    root.full_cap !== receipt.capUsd ||
    root.root_revision !== receipt.rootRevision ||
    (!terminal &&
      (run.status !== 'running' || run.completed_at !== null || run.error_message !== null))
  )
    throw new Error('Invalid priced settlement lease');
  if (terminal) checkStrictV2SettlementProjection(raw.history, receipt);
  else if (
    raw.history.runs.length !== receipt.children.length + 1 ||
    receipt.children.some((child) => {
      const row = raw.history.runs.find((item) => item.id === child.id);
      return (
        !row ||
        row.parent_run_id !== rootId ||
        row.status !== 'running' ||
        row.completed_at !== null ||
        row.error_message !== null
      );
    })
  )
    throw new Error('Invalid priced settlement children');
}

function verified(
  db: Database.Database,
  rootId: string,
  compatibility: StrictV2Compatibility,
  contract: StrictV2PersistedGenerationPricingContract,
  receipt: StrictV2PricedFinalSettlementReceipt,
  validate: PricedValidator,
  terminal: boolean,
): StrictV2PricedFinalSettlementReceipt {
  const before = (db.prepare('SELECT total_changes() AS count').get() as { count: number }).count;
  receipt = structuredClone(receipt);
  compatibility = structuredClone(compatibility);
  const raw = collectStrictV2RawHistoryWithPricing(db, rootId);
  checkLease(raw, rootId, receipt, terminal);
  const durableEvidenceSha256 = strictV2SettlementDurableCommitment(raw);
  const replayRaw = terminal
    ? {
        ...raw,
        history: {
          ...raw.history,
          runs: raw.history.runs.map((row) =>
            row.id === rootId ? { ...row, status: 'running' } : row,
          ),
        },
      }
    : raw;
  const { history, records, markers } = adaptExperimentalRawGenerationPricing(
    replayRaw,
    rootId,
    compatibility,
    contract,
  );
  rejectLegacyPricingDates(history, { records, markers });
  if (
    receipt.version !== 2 ||
    receipt.rootId !== rootId ||
    receipt.durableEvidenceSha256 !== durableEvidenceSha256 ||
    receipt.pricingEvidenceSha256 !== strictV2PricingEvidenceCommitment(records, markers)
  )
    throw new Error('Invalid priced settlement commitment');
  const result = validate(
    structuredClone({ history, receipt }),
    structuredClone(compatibility),
    structuredClone({ records, markers }),
  );
  const after = (db.prepare('SELECT total_changes() AS count').get() as { count: number }).count;
  if (before !== after || strictV2Encode(result).json !== strictV2Encode(receipt).json)
    throw new Error('Invalid priced settlement validation');
  return structuredClone(receipt);
}

export function insertExperimentalStrictV2PricedSettlement(
  db: Database.Database,
  receipt: StrictV2PricedFinalSettlementReceipt,
  compatibility: StrictV2Compatibility,
  contract: StrictV2PersistedGenerationPricingContract,
  validate: PricedValidator,
): void {
  assertStrictV2Transaction(db);
  db.transaction(() => {
    if (!strictV2SettlementBaseSchemaValid(db) || !strictV2SettlementAvailable(db, receipt.rootId))
      throw new Error('Priced settlement unavailable');
    const checked = verified(db, receipt.rootId, compatibility, contract, receipt, validate, false);
    const encoded = strictV2Encode(checked);
    db.prepare(
      'INSERT INTO main.strict_v2_final_settlements (root_id, generation, receipt_bytes, receipt_sha256) VALUES (?, ?, ?, ?)',
    ).run(checked.rootId, checked.generation, Buffer.from(encoded.json), encoded.sha256);
  })();
}

export function readExperimentalStrictV2PricedSettlement(
  db: Database.Database,
  rootId: string,
  compatibility: StrictV2Compatibility,
  contract: StrictV2PersistedGenerationPricingContract,
  validate: PricedValidator,
): StrictV2PricedFinalSettlementReceipt {
  if (db.inTransaction) throw new Error('Strict v2 settlement verification cannot nest');
  return db
    .transaction(() => {
      const receipt = readStrictV2SettlementReceipt<StrictV2PricedFinalSettlementReceipt>(
        db,
        rootId,
      );
      return verified(db, rootId, compatibility, contract, receipt, validate, true);
    })
    .deferred();
}
