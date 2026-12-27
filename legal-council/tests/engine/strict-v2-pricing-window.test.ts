import { describe, expect, it } from 'vitest';
import {
  boundStrictV2Pricing,
  estimateStrictV2ProxyPricing,
  freezeStrictV2Pricing,
  freezeStrictV2ProxyPricing,
} from '../../src/engine/strict-v2-pricing.js';
import {
  STRICT_PROVIDER_TIMEOUT_MS,
  strictV2MaxRunDurationMs,
  strictV2PricingValidThrough,
} from '../../src/engine/strict-v2-pricing-window.js';

const longest = strictV2MaxRunDurationMs({
  children: 3,
  actorsPerTurn: 4,
  callTimeoutMs: STRICT_PROVIDER_TIMEOUT_MS,
});

function request(provider: string, model: string, validFrom: string, maxRunDurationMs = longest) {
  return {
    provider,
    model,
    validFrom,
    validThrough: strictV2PricingValidThrough({ provider, model, validFrom, maxRunDurationMs }),
    maxInputTokens: 1000,
    maxOutputTokens: 1000,
    cacheMode: 'included-in-input-no-storage' as const,
  };
}

describe('strict pricing validity window', () => {
  it('lets a direct run started yesterday still price today', () => {
    const policy = freezeStrictV2Pricing(request('openai', 'gpt-6-astra', '2026-11-14'));
    expect(policy.ok).toBe(true);
    if (!policy.ok) return;
    expect(boundStrictV2Pricing(policy.value, '2026-11-15').ok).toBe(true);
  });

  it('lets a proxy run started yesterday still estimate today', () => {
    const policy = freezeStrictV2ProxyPricing(request('litellm', 'gpt-6-astra', '2026-11-14'));
    expect(policy.ok).toBe(true);
    if (!policy.ok) return;
    expect(estimateStrictV2ProxyPricing(policy.value, '2026-11-15').ok).toBe(true);
  });

  it('caps the window at the catalog provenance age that freezing accepts', () => {
    // The catalog was verified on 2026-10-25; 90 days later is 2027-01-23.
    expect(request('openai', 'gpt-6-astra', '2026-11-14').validThrough).toBe('2027-01-23');
    expect(request('litellm', 'any-alias', '2026-11-14').validThrough).toBe('2027-02-12');
  });

  it('covers only the run duration when it is shorter than the provenance cap', () => {
    expect(request('openai', 'gpt-6-astra', '2026-11-14', 36 * 3_600_000).validThrough).toBe(
      '2026-11-16',
    );
  });

  it('keeps a single-day window when nothing longer can be justified', () => {
    expect(request('openai', 'unknown-model', '2026-11-14').validThrough).toBe('2026-11-14');
    expect(request('openai', 'gpt-6-astra', '2027-02-01').validThrough).toBe('2027-02-01');
  });

  it('ends a proxy window before a scheduled catalog price change', () => {
    // gemini-3.8-flash doubles its rates on 2027-01-01; the proxy rates are frozen at launch.
    expect(request('litellm', 'gemini-3.8-flash', '2026-12-20').validThrough).toBe('2026-12-31');
    expect(request('litellm', 'gemini/gemini-3.8-flash', '2026-12-20').validThrough).toBe(
      '2026-12-31',
    );
    expect(request('litellm', 'gemini-3.8-flash', '2027-01-01').validThrough).toBe('2027-04-01');
  });
});
