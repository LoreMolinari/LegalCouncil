import { describe, expect, it } from 'vitest';
import { capabilityTable } from '../../src/engine/providers/models.js';
import { createGenerationPricingEvidence } from '../../src/engine/generation-pricing-evidence.js';
import { selectGenerationPricing } from '../../src/engine/generation-pricing-selection.js';
import type { GenerationPricingSelectionRequest } from '../../src/engine/generation-pricing-selection.js';
import type { StrictV2PricingRequest } from '../../src/engine/strict-v2-pricing.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { GenerationPricingCostContext } from '../../src/types/generation-pricing-cost.js';

const request: StrictV2PricingRequest = {
  provider: 'openai',
  model: 'gpt-6-astra',
  validFrom: '2026-11-15',
  validThrough: '2026-11-15',
  maxInputTokens: 300_000,
  maxOutputTokens: 10_000,
  cacheMode: 'included-in-input-no-storage',
};

function fixture(changes: Partial<StrictV2PricingRequest> = {}, generation = 1) {
  const identity = { rootId: 'root', generation };
  const settings = { ...request, ...changes };
  const created = createGenerationPricingEvidence(identity, settings);
  if (!created.ok) throw new Error(created.reason);
  const evidence = strictV2Encode(created.value);
  const context: GenerationPricingCostContext = {
    ...identity,
    provider: settings.provider,
    model: settings.model,
    record: { ...identity, evidence },
    marker: { ...identity, evidenceSha256: evidence.sha256 },
  };
  return { context, evidence: created.value };
}

describe('generation pricing selection', () => {
  it('preserves legacy only when explicitly selected without evidence', () => {
    expect(selectGenerationPricing({ mode: 'legacy' })).toEqual({ ok: true, mode: 'legacy' });
    const { context } = fixture();
    expect(
      selectGenerationPricing({
        mode: 'legacy',
        context,
      } as unknown as GenerationPricingSelectionRequest).ok,
    ).toBe(false);
    expect(selectGenerationPricing({} as GenerationPricingSelectionRequest).ok).toBe(false);
    expect(
      selectGenerationPricing({ mode: 'generation' } as GenerationPricingSelectionRequest).ok,
    ).toBe(false);
  });

  it.each([{}, { provider: 'litellm', model: 'openai/gpt-6-astra' }])(
    'selects detached retained evidence for %o',
    (settings) => {
      const { context, evidence } = fixture(settings);
      const selected = selectGenerationPricing({ mode: 'generation', context });
      expect(selected.ok).toBe(true);
      if (!selected.ok || selected.mode !== 'generation') throw new Error('Expected evidence');
      expect(selected.evidence).toEqual(evidence);
      expect(selected.evidence).not.toBe(evidence);
      expect(selected.evidence.policy).not.toBe(evidence.policy);
    },
  );

  it('binds root, generation, provider, model, marker and record', () => {
    const first = fixture();
    const second = fixture({ validFrom: '2026-11-16', validThrough: '2026-11-16' }, 2);
    for (const context of [
      { ...first.context, rootId: 'other' },
      { ...first.context, generation: 2 },
      { ...first.context, provider: 'anthropic' },
      { ...first.context, model: 'other' },
      { ...first.context, record: second.context.record },
      { ...first.context, marker: second.context.marker },
      { ...first.context, marker: { ...first.context.marker, evidenceSha256: '0'.repeat(64) } },
      { ...first.context, record: { ...first.context.record, rootId: 'other' } },
      { ...first.context, marker: { ...first.context.marker, rootId: 'other' } },
      { ...first.context, marker: { ...first.context.marker, generation: 2 } },
    ]) {
      expect(selectGenerationPricing({ mode: 'generation', context }).ok).toBe(false);
    }
    expect(selectGenerationPricing({ mode: 'generation', context: second.context }).ok).toBe(true);
  });

  it('rejects corrupt, noncanonical, or semantically altered retained evidence', () => {
    const { context, evidence } = fixture();
    const altered = strictV2Encode({ ...evidence, extra: true });
    const badRate = strictV2Encode({
      ...evidence,
      policy: { ...evidence.policy, maxOutputTokens: 0 },
    });
    for (const invalid of [
      { ...context.record.evidence, json: '{}' },
      { ...context.record.evidence, json: ` ${context.record.evidence.json}` },
      altered,
      badRate,
    ]) {
      expect(
        selectGenerationPricing({
          mode: 'generation',
          context: {
            ...context,
            record: { ...context.record, evidence: invalid },
            marker: { ...context.marker, evidenceSha256: invalid.sha256 },
          },
        }).ok,
      ).toBe(false);
    }
  });

  it('uses retained revisions rather than the mutable current catalog', () => {
    const { context, evidence } = fixture();
    const entry = capabilityTable.get(request.model);
    if (!entry) throw new Error('Missing model');
    const pricing = entry.pricing;
    try {
      entry.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: 1 }] }] };
      const selected = selectGenerationPricing({ mode: 'generation', context });
      expect(selected).toEqual({ ok: true, mode: 'generation', evidence });
    } finally {
      entry.pricing = pricing;
    }
  });
});
