import type {
  GenerationPricingEvidenceMarker,
  GenerationPricingEvidenceValidator,
  GenerationPricingHistoryRecord,
} from '../types/generation-pricing-history.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { decodeBlob } from './strict-v2-adapter-decode.js';
import type { collectStrictV2RawHistoryWithPricing } from './strict-v2-history.js';

type RawPricingHistory = ReturnType<typeof collectStrictV2RawHistoryWithPricing>;

/**
 * Check collected rows against independently supplied generation markers and a trusted
 * semantic validator. Unmarked evidence is rejected rather than silently activating it.
 */
export function validateGenerationPricingHistory(
  raw: RawPricingHistory,
  rootId: string,
  markers: readonly GenerationPricingEvidenceMarker[],
  validate: GenerationPricingEvidenceValidator,
): GenerationPricingHistoryRecord[] {
  if (
    typeof rootId !== 'string' ||
    !rootId ||
    typeof validate !== 'function' ||
    !Array.isArray(markers)
  )
    throw new Error('Invalid generation pricing history');
  const attempts = raw.history.attempts;
  const seen = new Set<number>();
  const records = raw.pricingEvidence.map((row) => {
    if (
      row.root_id !== rootId ||
      !Number.isSafeInteger(row.generation) ||
      Number(row.generation) <= 0 ||
      seen.has(Number(row.generation)) ||
      attempts.filter(
        (attempt) => attempt.root_id === rootId && attempt.generation === row.generation,
      ).length !== 1
    )
      throw new Error('Invalid generation pricing identity');
    const generation = Number(row.generation);
    seen.add(generation);
    const evidence = decodeBlob(row.evidence_bytes as Buffer, row.evidence_sha256 as string);
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence))
      throw new Error('Invalid generation pricing evidence');
    const encoded = strictV2Encode(evidence);
    return { rootId, generation, evidence: encoded };
  });
  const marked = new Set<number>();
  for (const marker of markers) {
    if (
      !marker ||
      marker.rootId !== rootId ||
      !Number.isSafeInteger(marker.generation) ||
      marker.generation <= 0 ||
      marked.has(marker.generation) ||
      typeof marker.evidenceSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(marker.evidenceSha256)
    )
      throw new Error('Invalid generation pricing marker');
    marked.add(marker.generation);
    const record = records.find((item) => item.generation === marker.generation);
    if (!record || record.evidence.sha256 !== marker.evidenceSha256)
      throw new Error('Missing or mismatched generation pricing evidence');
    const evidence = decodeBlob(
      Buffer.from(record.evidence.json),
      record.evidence.sha256,
    ) as Record<string, unknown>;
    if (validate(structuredClone(evidence), { rootId, generation: marker.generation }) !== true)
      throw new Error('Invalid generation pricing semantics');
  }
  if (marked.size !== records.length) throw new Error('Unmarked generation pricing evidence');
  return records.sort((left, right) => left.generation - right.generation);
}
