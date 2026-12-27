import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  boundStrictV2Pricing,
  estimateStrictV2Pricing,
  estimateStrictV2ProxyPricing,
  freezeStrictV2Pricing,
  freezeStrictV2ProxyPricing,
} from '../../src/engine/strict-v2-pricing.js';
import type { ProviderSnapshot } from '../../src/types/run-store.js';
import { prepareStrictV2BoundedRequest } from '../../src/services/strict-v2-request-bound.js';

const date = '2026-11-15';
const inputBound = { tokensPerByte: 1, framingTokens: 100 };

function fixture() {
  const pricing = freezeStrictV2Pricing({
    provider: 'openai',
    model: 'gpt-6-astra',
    validFrom: date,
    validThrough: date,
    maxInputTokens: 300_000,
    maxOutputTokens: 100,
    cacheMode: 'included-in-input-no-storage',
  });
  if (!pricing.ok) throw new Error(pricing.reason);
  const provider: ProviderSnapshot = {
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-6-astra',
    maxTokens: 100,
    maxTokensField: 'max_completion_tokens',
    temperature: null,
    stream: false,
    streamUsage: false,
    timeoutMs: 1000,
    extraBody: { seed: 3 },
    credentialScope: 'test',
  };
  return { provider, policy: pricing.value, params: { role: 'judge', tier: 1, prompt: 'é' } };
}

describe('strict v2 bounded request preparation', () => {
  it('captures immutable exact bytes and a conditional cost bound', () => {
    const { provider, policy, params } = fixture();
    const prepared = prepareStrictV2BoundedRequest(provider, policy, params, date, inputBound);
    const original = prepared.body;
    provider.model = 'changed';
    provider.extraBody.seed = 4;
    params.prompt = 'changed';
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(prepared.body).toBe(original);
    expect(prepared.requestBytes).toBe(Buffer.byteLength(original));
    expect(prepared.bodySha256).toBe(createHash('sha256').update(original).digest('hex'));
    expect(prepared.inputTokenUpperBound).toBe(prepared.messageUtf8Bytes + 100);
    expect(JSON.parse(original)).toMatchObject({
      model: 'gpt-6-astra',
      max_completion_tokens: 100,
      seed: 3,
      messages: [{ role: 'system' }, { role: 'user', content: 'é' }],
    });
    expect(prepared.costUpperBoundUsd).toBeGreaterThan(0);
    expect(prepared.costComplete).toBe(false);
  });

  it('bounds the cost of the prepared prompt, not of the policy input limit', () => {
    const { provider, policy, params } = fixture();
    const prepared = prepareStrictV2BoundedRequest(provider, policy, params, date, inputBound);
    const own = estimateStrictV2Pricing(policy, {
      inputTokens: prepared.inputTokenUpperBound,
      outputTokens: policy.maxOutputTokens,
      date,
    });
    const limit = boundStrictV2Pricing(policy, date);
    if (!own.ok || !limit.ok) throw new Error('pricing unavailable');
    expect(prepared.costUpperBoundUsd).toBe(own.value.costUsd);
    expect(prepared.costUpperBoundUsd).toBeLessThan(limit.value.costUsd / 100);
  });

  it('rejects invalid policy, mismatch, unsafe overrides, dates, and oversized bodies', () => {
    const { provider, policy, params } = fixture();
    expect(() =>
      prepareStrictV2BoundedRequest(provider, policy, params, '2026-11-16', inputBound),
    ).toThrow();
    expect(() =>
      prepareStrictV2BoundedRequest(
        provider,
        { ...policy, maxInputTokens: 1 },
        params,
        date,
        inputBound,
      ),
    ).toThrow();
    expect(() =>
      prepareStrictV2BoundedRequest(
        { ...provider, maxTokens: 99 },
        policy,
        params,
        date,
        inputBound,
      ),
    ).toThrow();
    expect(() =>
      prepareStrictV2BoundedRequest(
        { ...provider, extraBody: { model: 'override' } },
        policy,
        params,
        date,
        inputBound,
      ),
    ).toThrow();
    expect(() =>
      prepareStrictV2BoundedRequest(
        provider,
        policy,
        { ...params, prompt: 'é'.repeat(8 * 1024 * 1024) },
        date,
        { tokensPerByte: 1, framingTokens: 0 },
      ),
    ).toThrow('input exceeds');
    expect(() =>
      prepareStrictV2BoundedRequest(provider, policy, params, date, {
        tokensPerByte: 0,
        framingTokens: 0,
      }),
    ).toThrow();
    expect(() =>
      prepareStrictV2BoundedRequest(provider, policy, params, date, {
        tokensPerByte: 1,
        framingTokens: 300_000,
      }),
    ).toThrow('input exceeds');
  });
  it.each(['max_tokens', 'max_completion_tokens'] as const)(
    'prepares a proxy request with %s and an incomplete estimate',
    (maxTokensField) => {
      const { provider, params } = fixture();
      const proxy = {
        ...provider,
        provider: 'litellm' as const,
        baseUrl: 'https://proxy.example/v1/',
        model: 'openai/gpt-6-astra',
        maxTokensField,
      };
      const pricing = freezeStrictV2ProxyPricing({
        provider: proxy.provider,
        model: proxy.model,
        validFrom: date,
        validThrough: date,
        maxInputTokens: 300_000,
        maxOutputTokens: 100,
        cacheMode: 'included-in-input-no-storage',
      });
      if (!pricing.ok) throw new Error(pricing.reason);
      const prepared = prepareStrictV2BoundedRequest(
        proxy,
        pricing.value,
        params,
        date,
        inputBound,
      );
      expect(prepared.url).toBe('https://proxy.example/v1/chat/completions');
      expect(JSON.parse(prepared.body)).toMatchObject({
        model: proxy.model,
        [maxTokensField]: 100,
        seed: 3,
      });
      expect(prepared.costUpperBoundUsd).toBeNull();
      expect(prepared.proxyCostEstimateUsd).toBeGreaterThan(0);
      const limit = estimateStrictV2ProxyPricing(pricing.value, date);
      if (!limit.ok) throw new Error(limit.reason);
      expect(prepared.proxyCostEstimateUsd).toBeLessThan(limit.value.costUsd / 100);
      expect(prepared.costComplete).toBe(false);
      expect(() =>
        prepareStrictV2BoundedRequest(
          { ...proxy, model: 'other' },
          pricing.value,
          params,
          date,
          inputBound,
        ),
      ).toThrow();
      expect(() =>
        prepareStrictV2BoundedRequest(
          proxy,
          Object.assign({}, pricing.value, { extra: true }),
          params,
          date,
          inputBound,
        ),
      ).toThrow();
      expect(() =>
        prepareStrictV2BoundedRequest(proxy, pricing.value, params, '2026-11-16', inputBound),
      ).toThrow();
    },
  );
});
