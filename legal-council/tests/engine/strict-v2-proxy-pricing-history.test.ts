import { describe, expect, it } from 'vitest';
import { calculateCallCost } from '../../src/engine/providers/cost.js';
import { capabilityTable } from '../../src/engine/providers/models.js';
import {
  freezeStrictV2ProxyPricing,
  estimateStrictV2ProxyPricing,
} from '../../src/engine/strict-v2-pricing.js';
import {
  historicalStrictV2ProxyRates,
  verifyHistoricalStrictV2ProxyRates,
} from '../../src/engine/strict-v2-proxy-pricing-history.js';
import type { StrictV2ProxyPricingPolicy } from '../../src/engine/strict-v2-pricing.js';

function policy(model: string, date: string, maxInputTokens: number) {
  const result = freezeStrictV2ProxyPricing({
    provider: 'litellm',
    model,
    validFrom: date,
    validThrough: date,
    maxInputTokens,
    maxOutputTokens: 100,
    cacheMode: 'included-in-input-no-storage',
  });
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

describe('retained proxy pricing evidence', () => {
  it.each([
    'mock',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-4-5-20251001',
    'gpt-6-astra',
    'gpt-6.1-sol',
    'gpt-6-luna',
    'gemini-3.1-pro-preview',
    'gemini-3.8-flash',
    'mistral-large-3-25-12',
    'mistral-small-4-0-26-03',
    'ollama/qwen3:8b',
    'ollama/qwen3:32b',
    'ollama/gemma4:26b',
    'proxy-alias',
    'ollama/unknown',
  ])('reconstructs live launch rates for %s and routed variants', (model) => {
    for (const routed of [model, `proxy/${model}`, `proxy/nested/${model}`]) {
      for (const date of ['2026-11-14', '2026-12-31', '2027-01-01', '2027-01-02']) {
        for (const maxInputTokens of [1, 7, 200_000, 200_001, 272_000, 272_001, 1_000_000_000]) {
          const frozen = policy(routed, date, maxInputTokens);
          const input = calculateCallCost({
            modelId: routed,
            pricingDate: date,
            usage: { inputTokens: maxInputTokens, outputTokens: 0, source: 'estimate' },
          }).inputCost;
          const output = calculateCallCost({
            modelId: routed,
            pricingDate: date,
            usage: { inputTokens: maxInputTokens, outputTokens: 1_000_000, source: 'estimate' },
          }).outputCost;
          expect(historicalStrictV2ProxyRates(frozen)).toEqual({
            inputUsdPerMillion: (input * 1_000_000) / maxInputTokens,
            outputUsdPerMillion: output,
          });
        }
      }
    }
  });

  it('retains historical rates when the live catalog changes, and rejects changed rates', () => {
    const frozen = policy('openai/gpt-6-astra', '2026-11-14', 300_000);
    const rates = historicalStrictV2ProxyRates(frozen)!;
    const entry = capabilityTable.get('gpt-6-astra')!;
    const original = entry.pricing;
    const live = estimateStrictV2ProxyPricing(frozen, frozen.validFrom);
    try {
      entry.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: 1 }] }] };
      expect(estimateStrictV2ProxyPricing(frozen, frozen.validFrom)).not.toEqual(live);
      expect(verifyHistoricalStrictV2ProxyRates(frozen, rates)).toBe(true);
      expect(verifyHistoricalStrictV2ProxyRates(frozen, { ...rates, inputUsdPerMillion: 0 })).toBe(
        false,
      );
      expect(verifyHistoricalStrictV2ProxyRates(frozen, { ...rates, outputUsdPerMillion: 0 })).toBe(
        false,
      );
      expect(historicalStrictV2ProxyRates({ ...frozen, maxInputTokens: 0 })).toBeUndefined();
    } finally {
      entry.pricing = original;
    }
  });

  it('fails closed for malformed policies and pricing evidence', () => {
    const frozen = policy('gpt-6-luna', '2026-11-14', 7);
    const rates = historicalStrictV2ProxyRates(frozen)!;
    const invalidPolicies: unknown[] = [
      null,
      [],
      { ...frozen, version: 'other' },
      { ...frozen, provider: 'openai' },
      { ...frozen, validFrom: '2026-02-30' },
      { ...frozen, validThrough: '2026-11-13' },
      { ...frozen, maxInputTokens: 0 },
      { ...frozen, maxOutputTokens: 0 },
      { ...frozen, extra: true },
    ];
    for (const invalid of invalidPolicies) {
      expect(historicalStrictV2ProxyRates(invalid as StrictV2ProxyPricingPolicy)).toBeUndefined();
      expect(verifyHistoricalStrictV2ProxyRates(invalid as StrictV2ProxyPricingPolicy, rates)).toBe(
        false,
      );
    }
    const invalidRates: unknown[] = [
      null,
      [],
      {},
      { ...rates, inputUsdPerMillion: NaN },
      { ...rates, outputUsdPerMillion: Infinity },
      Object.create(rates),
      {
        ...rates,
        get inputUsdPerMillion(): number {
          throw new Error('accessed');
        },
      },
      new Proxy(rates, {
        getOwnPropertyDescriptor: () => {
          throw new Error('trap');
        },
      }),
    ];
    for (const invalid of invalidRates) {
      expect(verifyHistoricalStrictV2ProxyRates(frozen, invalid as typeof rates)).toBe(false);
    }
  });
});
