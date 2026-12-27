import type { GenerationPricingCostContext } from '../types/generation-pricing-cost.js';
import type { GenerationPricingEvidence } from '../types/generation-pricing-evidence.js';
import { strictV2Decode } from '../types/strict-v2-canonical.js';
import { validateGenerationPricingEvidence } from './generation-pricing-evidence.js';

export type GenerationPricingSelectionRequest =
  | {
      readonly mode: 'legacy';
      readonly context?: never;
    }
  | {
      readonly mode: 'generation';
      readonly context: GenerationPricingCostContext;
    };

type GenerationPricingSelection =
  | { readonly ok: true; readonly mode: 'legacy' }
  | {
      readonly ok: true;
      readonly mode: 'generation';
      readonly evidence: GenerationPricingEvidence;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Selects marked retained evidence, or explicitly delegates to legacy pricing.
 * The caller must independently authenticate the marker, record and identity
 * against validated history; matching hashes do not establish their provenance.
 * This does not authorize dispatch or prove provider billing.
 */
export function selectGenerationPricing(
  request: GenerationPricingSelectionRequest,
): GenerationPricingSelection {
  try {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error();
    if (request.mode === 'legacy') {
      if (Object.keys(request).join(',') !== 'mode') throw new Error();
      return { ok: true, mode: 'legacy' };
    }
    if (request.mode !== 'generation') throw new Error();
    const context = request.context;
    const { rootId, generation, provider, model, record, marker } = context;
    if (
      !record ||
      !marker ||
      record.rootId !== rootId ||
      record.generation !== generation ||
      marker.rootId !== rootId ||
      marker.generation !== generation ||
      marker.evidenceSha256 !== record.evidence?.sha256
    )
      throw new Error();
    const validated = validateGenerationPricingEvidence(strictV2Decode(record.evidence), {
      rootId,
      generation,
    });
    if (
      !validated.ok ||
      validated.value.policy.provider !== provider ||
      validated.value.policy.model !== model
    )
      throw new Error();
    return { ok: true, mode: 'generation', evidence: validated.value };
  } catch {
    return { ok: false, reason: 'Generation pricing selection unavailable' };
  }
}
