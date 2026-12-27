import type { RunSnapshot } from '../types/run-store.js';
import type { StrictV2Bytes } from '../types/strict-v2-history.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { createGenerationPricingEvidence } from './generation-pricing-evidence.js';
import {
  verifyHistoricalStrictV2Pricing,
  verifyStrictV2ProxyPricing,
} from './strict-v2-pricing.js';

type ProposalResult =
  | { readonly ok: true; readonly evidence: StrictV2Bytes; readonly previewToken: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Binds a fresh, single-day pricing proposal to an independently verified preview.
 * The caller must obtain the preview and snapshot in one read transaction and
 * recalculate this proposal inside the admission transaction before accepting it.
 */
export function proposeGenerationPricing(
  snapshot: Readonly<RunSnapshot>,
  rootId: string,
  generation: number,
  basePreviewToken: string,
  date: string,
): ProposalResult {
  try {
    if (
      !snapshot ||
      snapshot.root.id !== rootId ||
      !Number.isSafeInteger(generation) ||
      generation < 2 ||
      typeof basePreviewToken !== 'string' ||
      !/^[0-9a-f]{64}$/.test(basePreviewToken)
    )
      throw new Error();
    const provider = snapshot.provider;
    const policy = snapshot.pricing.policy;
    if (
      !(verifyHistoricalStrictV2Pricing(policy) || verifyStrictV2ProxyPricing(policy)) ||
      policy.provider !== provider.provider ||
      policy.model !== provider.model ||
      policy.maxOutputTokens !== provider.maxTokens
    )
      throw new Error();
    const proposal = createGenerationPricingEvidence(
      { rootId, generation },
      {
        provider: provider.provider,
        model: provider.model,
        validFrom: date,
        validThrough: date,
        maxInputTokens: policy.maxInputTokens,
        maxOutputTokens: policy.maxOutputTokens,
        cacheMode: policy.cacheMode,
      },
    );
    if (!proposal.ok) throw new Error();
    const evidence = strictV2Encode(proposal.value);
    const previewToken = strictV2Encode({
      domain: 'strict-v2-generation-pricing-preview-v1',
      rootId,
      generation,
      basePreviewToken,
      evidenceSha256: evidence.sha256,
    }).sha256;
    return { ok: true, evidence, previewToken };
  } catch {
    return { ok: false, reason: 'Generation pricing proposal unavailable' };
  }
}
