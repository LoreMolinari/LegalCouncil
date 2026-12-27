import { describe, expect, it } from 'vitest';
import { capabilityTable } from '../../src/engine/providers/models.js';
import {
  boundStrictV2Pricing,
  estimateHistoricalStrictV2Pricing,
  estimateStrictV2Pricing,
  freezeStrictV2Pricing,
  verifyHistoricalStrictV2Pricing,
  verifyStrictV2Pricing,
} from '../../src/engine/strict-v2-pricing.js';
import { retainedStrictV2CatalogEntries } from '../../src/engine/strict-v2-pricing-history-catalog.js';

const date = '2026-11-14';

describe('retained strict v2 pricing evidence', () => {
  it.each([
    ['openai', 'gpt-6-astra'],
    ['openai', 'gpt-6.1-sol'],
    ['openai', 'gpt-6-luna'],
    ['anthropic', 'claude-opus-5-5'],
    ['anthropic', 'claude-sonnet-5-5'],
    ['anthropic', 'claude-haiku-4-5-20251001'],
  ] as const)('reconstructs %s %s at both context limits', (provider, model) => {
    for (const maxInputTokens of [272_000, 272_001]) {
      const result = freezeStrictV2Pricing({
        provider,
        model,
        validFrom: date,
        validThrough: date,
        maxInputTokens,
        maxOutputTokens: 10_000,
        cacheMode: 'included-in-input-no-storage',
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(verifyHistoricalStrictV2Pricing(result.value)).toBe(true);
    }
  });

  it('replays retained rates after catalog changes but rejects live dispatch and tampering', () => {
    const entry = capabilityTable.get('gpt-6-astra')!;
    const result = freezeStrictV2Pricing({
      provider: 'openai',
      model: entry.id,
      validFrom: date,
      validThrough: date,
      maxInputTokens: 300_000,
      maxOutputTokens: 10_000,
      cacheMode: 'included-in-input-no-storage',
    });
    if (!result.ok) throw new Error(result.reason);
    const policy = result.value;
    const usage = { inputTokens: 20, outputTokens: 2, date };
    const original = entry.pricing;
    try {
      entry.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: 1 }] }] };
      expect(verifyStrictV2Pricing(policy)).toBe(false);
      expect(estimateStrictV2Pricing(policy, usage).ok).toBe(false);
      expect(boundStrictV2Pricing(policy, date).ok).toBe(false);
      expect(verifyHistoricalStrictV2Pricing(policy)).toBe(true);
      expect(estimateHistoricalStrictV2Pricing(policy, usage).ok).toBe(true);
      expect(estimateHistoricalStrictV2Pricing(policy, { ...usage, date: '2026-11-15' }).ok).toBe(
        false,
      );
      for (const changed of [
        { inputUsdPerMillion: 0 },
        { outputUsdPerMillion: 0 },
        { sourceUrls: ['https://example.com'] },
        { verifiedOn: '2026-10-26' },
        { provider: 'anthropic' },
        { model: 'unknown' },
        { validThrough: '2027-02-01' },
        { extra: true },
      ])
        expect(verifyHistoricalStrictV2Pricing({ ...policy, ...changed })).toBe(false);
    } finally {
      entry.pricing = original;
    }
  });

  it('fails closed if the retained catalog is mutated', () => {
    const retained = retainedStrictV2CatalogEntries('gpt-6-astra')[0]!;
    const original = retained.pricing;
    try {
      retained.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 0, outputPerMTok: 0 }] }] };
      expect(retainedStrictV2CatalogEntries('gpt-6-astra')).toEqual([]);
    } finally {
      retained.pricing = original;
    }
    expect(retainedStrictV2CatalogEntries('gpt-6-astra')).toHaveLength(1);
  });
});
