import { describe, expect, it } from 'vitest';
import { capabilityTable } from '../../src/engine/providers/models.js';
import { calculateCallCost } from '../../src/engine/providers/cost.js';
import {
  estimateStrictV2Pricing,
  freezeStrictV2Pricing,
  freezeStrictV2ProxyPricing,
  estimateStrictV2ProxyPricing,
  verifyStrictV2ProxyPricing,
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

function policy(overrides: Partial<StrictV2PricingRequest> = {}) {
  const result = freezeStrictV2Pricing({ ...request, ...overrides });
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

describe('strict v2 frozen catalog pricing', () => {
  it.each(['openai/gpt-6-astra', 'unknown-alias', 'ollama/qwen3:8b'])(
    'preserves the MVP proxy estimate for %s without asserting a charge bound',
    (model) => {
      const frozen = freezeStrictV2ProxyPricing({ ...request, provider: 'litellm', model });
      if (!frozen.ok) throw new Error(frozen.reason);
      expect(verifyStrictV2ProxyPricing(JSON.parse(JSON.stringify(frozen.value)))).toBe(true);
      const estimate = estimateStrictV2ProxyPricing(frozen.value, request.validFrom);
      expect(estimate).toEqual({
        ok: true,
        value: {
          costUsd: calculateCallCost({
            modelId: model,
            pricingDate: request.validFrom,
            usage: {
              inputTokens: request.maxInputTokens,
              outputTokens: request.maxOutputTokens,
              source: 'estimate',
            },
          }).totalCost,
          costComplete: false,
        },
      });
      expect(verifyStrictV2ProxyPricing({ ...frozen.value, extra: true })).toBe(false);
      expect(estimateStrictV2ProxyPricing(frozen.value, '2026-12-02').ok).toBe(false);
    },
  );

  it('rejects invalid proxy policies and does not accept them as catalog policies', () => {
    for (const changes of [
      { provider: 'openai' },
      { model: '' },
      { model: ' alias ' },
      { model: 'x'.repeat(513) },
      { maxInputTokens: 0 },
      { validThrough: '2026-11-13' },
    ])
      expect(freezeStrictV2ProxyPricing({ ...request, provider: 'litellm', ...changes }).ok).toBe(
        false,
      );
    const frozen = freezeStrictV2ProxyPricing({ ...request, provider: 'litellm' });
    if (!frozen.ok) throw new Error(frozen.reason);
    expect(verifyStrictV2Pricing(frozen.value)).toBe(false);
  });

  it('independently reconstructs the policy and rejects altered or malformed evidence', () => {
    const frozen = policy();
    expect(verifyStrictV2Pricing(JSON.parse(JSON.stringify(frozen)))).toBe(true);
    for (const altered of [
      null,
      {},
      { ...frozen, inputUsdPerMillion: 0 },
      { ...frozen, outputUsdPerMillion: 0 },
      { ...frozen, verifiedOn: '2026-10-26' },
      { ...frozen, sourceUrls: ['https://example.com'] },
      { ...frozen, model: 'unknown' },
      { ...frozen, provider: 'anthropic' },
      { ...frozen, validThrough: '2027-02-01' },
      { ...frozen, extra: true },
    ])
      expect(verifyStrictV2Pricing(altered)).toBe(false);
  });

  it('copies provenance and takes the worst reachable context and cache rates', () => {
    const frozen = policy();
    expect(frozen).toMatchObject({
      version: 'catalog-bound-v1',
      provider: 'openai',
      model: 'gpt-6-astra',
      verifiedOn: '2026-10-25',
      inputUsdPerMillion: 50,
      outputUsdPerMillion: 75,
      cacheMode: 'included-in-input-no-storage',
    });
    expect(frozen.sourceUrls).toEqual(
      capabilityTable.get(request.model)!.pricingProvenance.sourceUrls,
    );
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.sourceUrls)).toBe(true);
    expect(policy({ maxInputTokens: 272_000 })).toMatchObject({
      inputUsdPerMillion: 25,
      outputUsdPerMillion: 50,
    });
    expect(policy({ maxInputTokens: 272_001 })).toMatchObject({
      inputUsdPerMillion: 50,
      outputUsdPerMillion: 75,
    });
  });

  it('computes a rounded-up local bound without claiming cost completeness', () => {
    const frozen = policy();
    const result = estimateStrictV2Pricing(frozen, {
      inputTokens: 300_000,
      outputTokens: 10_000,
      date: '2026-11-14',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.costUsd).toBeGreaterThanOrEqual(15.75);
    expect(result.value.costComplete).toBe(false);
    expect(
      estimateStrictV2Pricing(frozen, {
        inputTokens: 0,
        outputTokens: 0,
        date: '2026-12-01',
      }),
    ).toEqual({ ok: true, value: { costUsd: 0, costComplete: false } });
  });

  it('refuses unknown, routed, mismatched and proxy model identities', () => {
    for (const changes of [
      { model: 'unknown' },
      { model: 'openai/gpt-6-astra' },
      { provider: 'anthropic' },
      { provider: 'litellm' },
      { provider: 'mock', model: 'mock' },
    ])
      expect(freezeStrictV2Pricing({ ...request, ...changes }).ok).toBe(false);
  });

  it('rejects stale, future, malformed and unbounded policies', () => {
    for (const changes of [
      { validFrom: '2026-10-24' },
      { validThrough: '2027-01-24' },
      { validFrom: '2026-02-30' },
      { validThrough: '2026-11-13' },
      { maxInputTokens: 0 },
      { maxOutputTokens: 1_000_000_001 },
      { maxOutputTokens: Infinity },
      { cacheMode: 'unknown' as StrictV2PricingRequest['cacheMode'] },
    ])
      expect(freezeStrictV2Pricing({ ...request, ...changes }).ok).toBe(false);
    expect(freezeStrictV2Pricing({ ...request, validThrough: '2027-01-23' }).ok).toBe(true);
  });

  it('rejects usage outside the frozen bounds or validity window', () => {
    const frozen = policy();
    for (const usage of [
      { inputTokens: 300_001, outputTokens: 0, date: '2026-11-14' },
      { inputTokens: 0, outputTokens: 10_001, date: '2026-11-14' },
      { inputTokens: -1, outputTokens: 0, date: '2026-11-14' },
      { inputTokens: 0.5, outputTokens: 0, date: '2026-11-14' },
      { inputTokens: 0, outputTokens: 0, date: '2026-11-13' },
      { inputTokens: 0, outputTokens: 0, date: '2026-12-02' },
    ])
      expect(estimateStrictV2Pricing(frozen, usage).ok).toBe(false);
  });

  it('refuses estimates from policies inconsistent with the catalog', () => {
    const frozen = policy();
    const usage = { inputTokens: 1, outputTokens: 1, date: '2026-11-14' };
    for (const altered of [
      { ...frozen, inputUsdPerMillion: 0 },
      { ...frozen, outputUsdPerMillion: 0 },
      { ...frozen, maxInputTokens: 272_000 },
      { ...frozen, validThrough: '2027-02-01' },
      { ...frozen, sourceUrls: ['https://example.com'] },
      { ...frozen, extra: true },
    ])
      expect(estimateStrictV2Pricing(altered, usage).ok).toBe(false);
  });

  it('rejects storage charges in catalog schedules, including future schedules', () => {
    const entry = capabilityTable.get(request.model)!;
    const original = entry.pricing;
    try {
      entry.pricing = {
        schedules: [
          { contextBands: [{ inputPerMTok: 1, outputPerMTok: 2 }] },
          {
            effectiveOn: '2026-11-20',
            contextBands: [{ inputPerMTok: 1, outputPerMTok: 2 }],
            cacheStoragePerMTokHour: 0.01,
          },
        ],
      };
      expect(freezeStrictV2Pricing(request).ok).toBe(false);
      expect(freezeStrictV2Pricing({ ...request, validThrough: '2026-11-19' }).ok).toBe(false);
      entry.pricing.schedules[1]!.cacheStoragePerMTokHour = 0;
      expect(freezeStrictV2Pricing(request).ok).toBe(true);
    } finally {
      entry.pricing = original;
    }
  });

  it.each([
    ['openai', 'gpt-6-astra'],
    ['anthropic', 'claude-opus-5-5'],
  ])('rejects unknown pricing charges for %s', (provider, model) => {
    const entry = capabilityTable.get(model)!;
    const original = entry.pricing;
    try {
      const baseline = policy({ provider, model });
      const band = { inputPerMTok: 1, outputPerMTok: 2 };
      for (const pricing of [
        { schedules: [{ contextBands: [band] }], requestFee: 1 },
        { schedules: [{ contextBands: [band], requestFee: 1 }] },
        { schedules: [{ contextBands: [{ ...band, requestFee: 1 }] }] },
        {
          schedules: [
            { contextBands: [band] },
            { effectiveOn: '2026-12-02' as const, contextBands: [band], requestFee: 1 },
          ] as const,
        },
        { schedules: [{ contextBands: [{ ...band, cacheWritePerMTok: { '24h': 1 } }] }] },
      ]) {
        entry.pricing = pricing as unknown as typeof entry.pricing;
        expect(freezeStrictV2Pricing({ ...request, provider, model }).ok).toBe(false);
        expect(verifyStrictV2Pricing(baseline)).toBe(false);
      }
    } finally {
      entry.pricing = original;
    }
  });

  it('uses cache-write prices rather than ordinary input rates for Anthropic', () => {
    expect(policy({ provider: 'anthropic', model: 'claude-opus-5-5' })).toMatchObject({
      inputUsdPerMillion: 8,
      outputUsdPerMillion: 20,
    });
  });

  it('covers announced changes inside the validity interval and freezes a detached copy', () => {
    const entry = capabilityTable.get(request.model)!;
    const original = entry.pricing;
    try {
      entry.pricing = {
        schedules: [
          { contextBands: [{ inputPerMTok: 1, outputPerMTok: 2 }] },
          {
            effectiveOn: '2026-11-20',
            contextBands: [{ inputPerMTok: 7, outputPerMTok: 9 }],
          },
        ],
      };
      const frozen = policy();
      expect(frozen).toMatchObject({ inputUsdPerMillion: 7, outputUsdPerMillion: 9 });
      expect(policy({ validThrough: '2026-11-19' })).toMatchObject({
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
      });
      entry.pricing.schedules[1]!.contextBands[0]!.inputPerMTok = 100;
      expect(frozen.inputUsdPerMillion).toBe(7);
    } finally {
      entry.pricing = original;
    }
  });

  it('rejects invalid provenance and malformed catalog schedules', () => {
    const entry = capabilityTable.get(request.model)!;
    const originalPricing = entry.pricing;
    const originalProvenance = entry.pricingProvenance;
    try {
      entry.pricingProvenance = { verifiedOn: '2026-10-25', sourceUrls: ['http://evil.test'] };
      expect(freezeStrictV2Pricing(request).ok).toBe(false);
      entry.pricingProvenance = originalProvenance;
      entry.pricing = {
        schedules: [{ contextBands: [{ maxInputTokens: 100, inputPerMTok: 1, outputPerMTok: 2 }] }],
      };
      expect(freezeStrictV2Pricing(request).ok).toBe(false);
      entry.pricing = {
        schedules: [
          { contextBands: [{ inputPerMTok: 1, outputPerMTok: 2 }] },
          { effectiveOn: '2026-11-20', contextBands: [{ inputPerMTok: 1, outputPerMTok: 2 }] },
          { effectiveOn: '2026-11-19', contextBands: [{ inputPerMTok: 1, outputPerMTok: 2 }] },
        ],
      };
      expect(freezeStrictV2Pricing(request).ok).toBe(false);
    } finally {
      entry.pricing = originalPricing;
      entry.pricingProvenance = originalProvenance;
    }
  });

  it('fails closed on malformed runtime catalog values without throwing', () => {
    const entry = capabilityTable.get(request.model)!;
    const originalPricing = entry.pricing;
    const originalProvenance = entry.pricingProvenance;
    const frozen = policy();
    try {
      for (const provenance of [
        null,
        { verifiedOn: '2026-10-25', sourceUrls: null },
        { verifiedOn: '2026-10-25', sourceUrls: [42] },
        { verifiedOn: '2026-10-25', sourceUrls: frozen.sourceUrls, extra: true },
      ]) {
        entry.pricingProvenance = provenance as unknown as typeof entry.pricingProvenance;
        expect(freezeStrictV2Pricing(request).ok).toBe(false);
        expect(verifyStrictV2Pricing(frozen)).toBe(false);
      }
      entry.pricingProvenance = originalProvenance;
      for (const pricing of [
        { schedules: [null] },
        { schedules: [{ contextBands: [null] }] },
        { schedules: [{ contextBands: [{ inputPerMTok: '1', outputPerMTok: 2 }] }] },
        { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: null }] }] },
        {
          schedules: [
            { contextBands: [{ inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: '1' }] },
          ],
        },
      ]) {
        entry.pricing = pricing as unknown as typeof entry.pricing;
        expect(freezeStrictV2Pricing(request).ok).toBe(false);
        expect(verifyStrictV2Pricing(frozen)).toBe(false);
      }
    } finally {
      entry.pricing = originalPricing;
      entry.pricingProvenance = originalProvenance;
    }
  });
});
