import type Database from 'better-sqlite3';
import type { StrictV2Compatibility } from '../types/strict-v2-history.js';
import type { StrictV2PersistedGenerationPricingContract } from '../types/strict-v2-replay-contract.js';
import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';
import { adaptStrictV2GenerationRawHistory } from './strict-v2-adapter-generations.js';
import { validateJournalGenerationPricingEvidence } from './strict-v2-adapter-semantic-events.js';
import { collectStrictV2RawHistoryWithPricing } from './strict-v2-history.js';

type PricingHistory = ReturnType<typeof collectStrictV2RawHistoryWithPricing>;

function legacyProjection(raw: PricingHistory): PricingHistory['history'] {
  const history = {
    ...raw.history,
    journal: raw.history.journal.map((row) => ({ ...row })),
    operations: raw.history.operations.map((row) => ({ ...row })),
  };
  for (const [index, row] of history.journal.entries()) {
    const envelope = strictV2Decode({
      json: (row.arguments_bytes as Buffer).toString('utf8'),
      sha256: row.arguments_sha256 as string,
    }) as { arguments: Record<string, unknown> };
    if (!Object.hasOwn(envelope.arguments, 'generationPricingSha256')) continue;
    delete envelope.arguments.generationPricingSha256;
    const encoded = strictV2Encode(envelope);
    const operation = history.operations.find((item) => item.operation_id === row.operation_id);
    if (!operation) throw new Error('Missing generation pricing operation');
    history.journal[index].arguments_bytes = Buffer.from(encoded.json);
    history.journal[index].arguments_sha256 = encoded.sha256;
    operation.arguments_bytes = Buffer.from(encoded.json);
    operation.arguments_sha256 = encoded.sha256;
  }
  return history;
}

export function adaptExperimentalRawGenerationPricing(
  raw: PricingHistory,
  rootId: string,
  compatibility: StrictV2Compatibility,
  contract: StrictV2PersistedGenerationPricingContract,
) {
  if (
    !contract ||
    typeof contract.validateEvidence !== 'function' ||
    typeof contract.verify !== 'function'
  )
    throw new Error('Generation pricing verification unavailable');
  const records = validateJournalGenerationPricingEvidence(raw, rootId, contract.validateEvidence);
  const pricing = {
    records,
    markers: records.map((record) => ({
      rootId: record.rootId,
      generation: record.generation,
      evidenceSha256: record.evidence.sha256,
    })),
  };
  const result = adaptStrictV2GenerationRawHistory(legacyProjection(raw), rootId, compatibility, {
    replay: () => {
      throw new Error('Replay without verification is unavailable');
    },
    verify: (history, binding) => contract.verify(history, binding, structuredClone(pricing)),
  });
  return { ...result, ...pricing, admissionAllowed: false as const };
}

export function adaptExperimentalPersistedGenerationPricing(
  db: Database.Database,
  rootId: string,
  compatibility: StrictV2Compatibility,
  contract: StrictV2PersistedGenerationPricingContract,
) {
  const read = () =>
    adaptExperimentalRawGenerationPricing(
      collectStrictV2RawHistoryWithPricing(db, rootId),
      rootId,
      compatibility,
      contract,
    );
  return db.inTransaction ? read() : db.transaction(read).deferred();
}
