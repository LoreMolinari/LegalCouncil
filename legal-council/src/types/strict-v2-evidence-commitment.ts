import type { GenerationPricingHistoryRecord } from './generation-pricing-history.js';
import { strictV2Decode, strictV2Encode } from './strict-v2-canonical.js';
import type { StrictV2Bytes, StrictV2History } from './strict-v2-history.js';

export function strictV2PricedEvidenceCommitment(
  history: StrictV2History,
  records: readonly GenerationPricingHistoryRecord[],
): StrictV2Bytes {
  if (
    !history ||
    typeof history.root?.id !== 'string' ||
    !history.root.id ||
    !Array.isArray(records)
  )
    throw new Error('Invalid priced evidence commitment');
  const seen = new Set<number>();
  const pricing = records.map((record) => {
    if (
      !record ||
      record.rootId !== history.root.id ||
      !Number.isSafeInteger(record.generation) ||
      record.generation <= 0 ||
      seen.has(record.generation)
    )
      throw new Error('Invalid priced evidence identity');
    const evidence = strictV2Decode(record.evidence);
    if (
      !evidence ||
      typeof evidence !== 'object' ||
      Array.isArray(evidence) ||
      !('rootId' in evidence) ||
      evidence.rootId !== record.rootId ||
      !('generation' in evidence) ||
      evidence.generation !== record.generation
    )
      throw new Error('Invalid priced evidence identity');
    seen.add(record.generation);
    return { rootId: record.rootId, generation: record.generation, evidence: record.evidence };
  });
  pricing.sort((left, right) => left.generation - right.generation);
  return strictV2Encode({ version: 'strict-v2-priced-evidence-v1', history, pricing });
}
