import { describe, it, expect } from 'vitest';
import { calculateCallCost } from '../../src/engine/providers/cost.js';
import { capabilityTable } from '../../src/engine/providers/models.js';
const price = (modelId: string, inputTokens: number, outputTokens = 0, extra: object = {}) =>
  calculateCallCost({
    modelId,
    usage: { inputTokens, outputTokens, source: 'provider', ...extra },
    pricingDate: '2026-12-31',
  });
describe('model cost arithmetic', () => {
  it('prices cache-read observations and charges ordinary input when cache facts are absent', () => {
    expect(price('claude-opus-5-5', 100, 0, { cachedInputTokens: 40 }).totalCost).toBeCloseTo(
      (60 * 4 + 40 * 0.2) / 1e6,
    );
    expect(price('claude-opus-5-5', 100).totalCost).toBeCloseTo(0.0004);
  });
  it('charges explicit disjoint cache writes at per-window rates without synthetic writes', () => {
    const noWrite = price('claude-opus-5-5', 100);
    const write = price('claude-opus-5-5', 100, 0, { cacheWriteTokens: { '5m': 30, '1h': 20 } });
    expect(noWrite.cacheWriteCost).toBe(0);
    expect(write.inputCost).toBeCloseTo((50 * 4) / 1e6);
    expect(write.cacheWriteCost).toBeCloseTo((30 * 5 + 20 * 8) / 1e6);
  });
  it('selects OpenAI bands on input prompt thresholds, including cached and output rates', () => {
    expect(price('gpt-6-astra', 272_000, 1_000_000).outputCost).toBe(50);
    expect(price('gpt-6-astra', 272_001, 1_000_000).outputCost).toBe(75);
    expect(price('gpt-6-astra', 272_001, 0, { cachedInputTokens: 100 }).cacheReadCost).toBeCloseTo(
      0.0002,
    );
  });
  it('prices Gemini storage independently and selects effective schedule exactly', () => {
    const before = calculateCallCost({
      modelId: 'gemini-3.8-flash',
      usage: { inputTokens: 1_000_000, outputTokens: 0, source: 'provider' },
      pricingDate: '2026-12-31',
    });
    const at = calculateCallCost({
      modelId: 'gemini-3.8-flash',
      usage: { inputTokens: 1_000_000, outputTokens: 0, source: 'provider' },
      pricingDate: '2027-01-01',
    });
    expect(before.inputCost).toBe(0.75);
    expect(at.inputCost).toBe(1.5);
    expect(
      price('gemini-3.1-pro-preview', 200_001, 0, {
        cachedInputTokens: 200_000,
        cacheStorageTokenHours: 1_000_000,
      }).cacheReadCost,
    ).toBe(0.08);
    expect(
      price('gemini-3.1-pro-preview', 200_001, 0, { cacheStorageTokenHours: 1_000_000 })
        .cacheStorageCost,
    ).toBe(4.5);
  });
  it('preserves exact local zero, applies conservative unknown fallback, and preserves precision', () => {
    expect(price('ollama/qwen3:32b', 1_000_000).totalCost).toBe(0);
    const fallback = price('unknown-model', 1_000_000, 1_000_000);
    const rates = [...capabilityTable.values()].flatMap((entry) =>
      entry.pricing.schedules.flatMap((schedule) => schedule.contextBands),
    );
    expect(fallback.source).toBe('catalog-fallback');
    expect(fallback.inputCost).toBe(Math.max(...rates.map((band) => band.inputPerMTok)));
    expect(fallback.outputCost).toBe(Math.max(...rates.map((band) => band.outputPerMTok)));
    const one = price('mistral-small-4-0-26-03', 1_000);
    expect(one.totalCost).toBe(0.00015);
    expect(Array.from({ length: 100 }, () => one.totalCost).reduce((a, b) => a + b, 0)).toBeCloseTo(
      0.015,
    );
  });
  it('rejects overlapping or malformed usage and provenance is not pricing', () => {
    expect(() =>
      price('gpt-6-astra', 100, 0, { cachedInputTokens: 80, cacheWriteTokens: { '30m': 21 } }),
    ).toThrow();
    expect(
      price('gemini-3.1-pro-preview', 10, 0, { cacheStorageTokenHours: 0.5 }).cacheStorageCost,
    ).toBeGreaterThan(0);
    for (const invalid of [-0.1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() =>
        price('gemini-3.1-pro-preview', 10, 0, { cacheStorageTokenHours: invalid }),
      ).toThrow();
    for (const invalid of [1.5, Number.MAX_SAFE_INTEGER + 1])
      expect(() => price('claude-opus-5-5', invalid)).toThrow();
    const entry = capabilityTable.get('gpt-6.1-sol')!;
    const before = price(entry.id, 50_000);
    capabilityTable.set(entry.id, {
      ...entry,
      pricingProvenance: {
        ...entry.pricingProvenance,
        sourceUrls: ['https://example.com/'],
        verifiedOn: '2026-10-25',
      },
    });
    expect(price(entry.id, 50_000)).toEqual(before);
    capabilityTable.set(entry.id, entry);
  });
  it('fails loudly rather than pricing an unknown model from an empty catalog', () => {
    const entries = [...capabilityTable.entries()];
    capabilityTable.clear();
    try {
      expect(() => price('missing-model', 100)).toThrow('pricing catalogue is empty');
    } finally {
      for (const [id, model] of entries) capabilityTable.set(id, model);
    }
  });
});
