import { describe, expect, it } from 'vitest';
import { capabilityTable } from '../../src/engine/providers/models.js';
import {
  estimateStrictV2Pricing,
  freezeStrictV2Pricing,
  verifyStrictV2Pricing,
  type StrictV2PricingRequest,
} from '../../src/engine/strict-v2-pricing.js';

const request: StrictV2PricingRequest = {
  provider: 'openai',
  model: 'gpt-6-astra',
  validFrom: '2026-11-14',
  validThrough: '2026-12-01',
  maxInputTokens: 300_000,
  maxOutputTokens: 10_000,
  cacheMode: 'included-in-input-no-storage',
};

describe('strict v2 sparse catalog evidence', () => {
  it('rejects missing provenance entries rather than freezing them as null', () => {
    const entry = capabilityTable.get(request.model)!;
    const original = entry.pricingProvenance;
    const baseline = freezeStrictV2Pricing(request);
    if (!baseline.ok) throw new Error(baseline.reason);
    try {
      const sparseSources = [
        original.sourceUrls[0],
        original.sourceUrls[0],
        original.sourceUrls[0],
      ];
      delete sparseSources[1];
      for (const sources of [new Array<string>(1), sparseSources]) {
        entry.pricingProvenance = {
          ...original,
          sourceUrls: sources as unknown as typeof original.sourceUrls,
        };
        expect(freezeStrictV2Pricing(request).ok).toBe(false);
        expect(verifyStrictV2Pricing(baseline.value)).toBe(false);
        expect(
          estimateStrictV2Pricing(baseline.value, {
            inputTokens: 1,
            outputTokens: 1,
            date: request.validFrom,
          }).ok,
        ).toBe(false);
      }
    } finally {
      entry.pricingProvenance = original;
    }
  });

  it('rejects missing price schedules or context bands', () => {
    const entry = capabilityTable.get(request.model)!;
    const original = entry.pricing;
    const band = { inputPerMTok: 1, outputPerMTok: 2 };
    try {
      const sparseBands = [band, band, band];
      delete sparseBands[1];
      for (const pricing of [
        { schedules: new Array(1) },
        { schedules: [{ contextBands: new Array(1) }] },
        { schedules: [{ contextBands: sparseBands }] },
      ]) {
        entry.pricing = pricing as unknown as typeof entry.pricing;
        expect(freezeStrictV2Pricing(request).ok).toBe(false);
      }
    } finally {
      entry.pricing = original;
    }
  });
});
