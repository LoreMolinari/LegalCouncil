import type {
  GenerationPricingEvidenceMarker,
  GenerationPricingHistoryRecord,
} from './generation-pricing-history.js';
import { strictV2Decode, strictV2Encode } from './strict-v2-canonical.js';

export function strictV2PricingEvidenceCommitment(
  records: readonly GenerationPricingHistoryRecord[],
  markers: readonly GenerationPricingEvidenceMarker[],
): string {
  if (!Array.isArray(records) || !Array.isArray(markers) || records.length === 0)
    throw new Error('Missing settlement pricing evidence');
  const sorted = [...records].sort((left, right) => left.generation - right.generation);
  const seen = new Set<number>();
  for (const record of sorted) {
    const matching = markers.filter((marker) => marker.generation === record.generation);
    if (
      !record.rootId ||
      !Number.isSafeInteger(record.generation) ||
      record.generation <= 0 ||
      seen.has(record.generation) ||
      matching.length !== 1 ||
      matching[0].rootId !== record.rootId ||
      matching[0].evidenceSha256 !== record.evidence.sha256
    )
      throw new Error('Invalid settlement pricing evidence');
    strictV2Decode(record.evidence);
    seen.add(record.generation);
  }
  if (markers.length !== records.length) throw new Error('Invalid settlement pricing markers');
  return strictV2Encode({ version: 'settlement-pricing-evidence-v1', records: sorted }).sha256;
}
