import { describe, expect, it } from 'vitest';
import {
  boundStrictV2Pricing,
  estimateStrictV2Pricing,
  freezeStrictV2Pricing,
} from '../../src/engine/strict-v2-pricing.js';
import { capabilityTable } from '../../src/engine/providers/models.js';

const date = '2026-11-14';

function policy(provider: 'openai' | 'anthropic', model: string) {
  const result = freezeStrictV2Pricing({
    provider,
    model,
    validFrom: date,
    validThrough: '2026-12-01',
    maxInputTokens: 300_000,
    maxOutputTokens: 10_000,
    cacheMode: 'included-in-input-no-storage',
  });
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

describe('strict v2 conditional pricing bound', () => {
  it.each([
    ['openai', 'gpt-6-astra'],
    ['anthropic', 'claude-opus-5-5'],
  ] as const)('bounds all in-policy usage for %s', (provider, model) => {
    const frozen = policy(provider, model);
    const bound = boundStrictV2Pricing(frozen, date);
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    expect(Number.isFinite(bound.value.costUsd)).toBe(true);
    expect(bound.value.costComplete).toBe(false);
    for (const inputTokens of [0, 1, 272_000, 272_001, 300_000]) {
      for (const outputTokens of [0, 1, 10_000]) {
        const estimate = estimateStrictV2Pricing(frozen, { inputTokens, outputTokens, date });
        expect(estimate.ok).toBe(true);
        if (estimate.ok) expect(estimate.value.costUsd).toBeLessThanOrEqual(bound.value.costUsd);
      }
    }
  });

  it('rejects tampered policies and dates outside the frozen window', () => {
    const frozen = policy('openai', 'gpt-6-astra');
    expect(boundStrictV2Pricing(frozen, '2026-11-13').ok).toBe(false);
    expect(boundStrictV2Pricing(frozen, '2026-12-02').ok).toBe(false);
    expect(boundStrictV2Pricing(frozen, '2026-02-30').ok).toBe(false);
    expect(boundStrictV2Pricing({ ...frozen, maxInputTokens: 0 }, date).ok).toBe(false);
    expect(boundStrictV2Pricing({ ...frozen, inputUsdPerMillion: 0 }, date).ok).toBe(false);
  });

  it('does not round a positive subnormal token charge down to zero', () => {
    const entry = capabilityTable.get('gpt-6-astra')!;
    const original = entry.pricing;
    try {
      entry.pricing = {
        schedules: [{ contextBands: [{ inputPerMTok: Number.MIN_VALUE, outputPerMTok: 0 }] }],
      };
      const frozen = policy('openai', 'gpt-6-astra');
      const estimate = estimateStrictV2Pricing(frozen, {
        inputTokens: 1,
        outputTokens: 0,
        date,
      });
      expect(estimate).toEqual({
        ok: true,
        value: { costUsd: Number.MIN_VALUE, costComplete: false },
      });
    } finally {
      entry.pricing = original;
    }
  });
});
