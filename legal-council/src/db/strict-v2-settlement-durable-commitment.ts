import { strictV2Encode } from '../types/strict-v2-canonical.js';
import type { collectStrictV2RawHistoryWithPricing } from './strict-v2-history.js';

type Raw = ReturnType<typeof collectStrictV2RawHistoryWithPricing>;

function bytes(value: unknown): string {
  if (!Buffer.isBuffer(value)) throw new Error('Invalid durable settlement bytes');
  return value.toString('hex');
}

export function strictV2SettlementDurableCommitment(raw: Raw): string {
  const journal = raw.history.journal.map((row) => ({
    rootId: row.root_id,
    generation: row.generation,
    revision: row.root_revision,
    protocolVersion: row.protocol_version,
    operationId: row.operation_id,
    kind: row.operation_type,
    childId: row.child_id,
    preChildRevision: row.pre_child_revision,
    postChildRevision: row.post_child_revision,
    checkpointSha256: row.checkpoint_sha256,
    createdAt: row.created_at,
    bytes: bytes(row.arguments_bytes),
    sha256: row.arguments_sha256,
  }));
  const operations = raw.history.operations.map((row) => ({
    rootId: row.root_id,
    generation: row.generation,
    operationId: row.operation_id,
    kind: row.kind,
    arguments: bytes(row.arguments_bytes),
    argumentsSha256: row.arguments_sha256,
    result: bytes(row.result_bytes),
    resultSha256: row.result_sha256,
  }));
  operations.sort((left, right) =>
    String(left.operationId) < String(right.operationId)
      ? -1
      : String(left.operationId) > String(right.operationId)
        ? 1
        : 0,
  );
  const pricing = raw.pricingEvidence.map((row) => ({
    rootId: row.root_id,
    generation: row.generation,
    bytes: bytes(row.evidence_bytes),
    sha256: row.evidence_sha256,
  }));
  return strictV2Encode({
    version: 'strict-v2-durable-settlement-evidence-v1',
    journal,
    operations,
    pricing,
  }).sha256;
}
