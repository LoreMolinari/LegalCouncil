import { describe, expect, it } from 'vitest';
import { capabilityTable } from '../../src/engine/providers/models.js';
import {
  createGenerationPricingEvidence,
  validateGenerationPricingEvidence,
} from '../../src/engine/generation-pricing-evidence.js';
import type { StrictV2PricingRequest } from '../../src/engine/strict-v2-pricing.js';

const identity = { rootId: 'root', generation: 1 };
const request: StrictV2PricingRequest = {
  provider: 'openai',
  model: 'gpt-6-astra',
  validFrom: '2026-11-15',
  validThrough: '2026-11-15',
  maxInputTokens: 300_000,
  maxOutputTokens: 10_000,
  cacheMode: 'included-in-input-no-storage',
};

function evidence(changes: Partial<StrictV2PricingRequest> = {}) {
  const result = createGenerationPricingEvidence(identity, { ...request, ...changes });
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

describe('generation pricing evidence', () => {
  it('creates detached, identity-bound direct evidence for distinct generations', () => {
    const first = evidence();
    const next = createGenerationPricingEvidence(
      { rootId: 'root', generation: 2 },
      { ...request, validFrom: '2026-11-16', validThrough: '2026-11-16' },
    );
    expect(first.kind).toBe('catalog-bound');
    expect(next.ok).toBe(true);
    expect(validateGenerationPricingEvidence(first, identity).ok).toBe(true);
    expect(validateGenerationPricingEvidence(first, { ...identity, generation: 2 }).ok).toBe(false);
    expect(validateGenerationPricingEvidence(first, { ...identity, rootId: 'other' }).ok).toBe(
      false,
    );
    const loaded = validateGenerationPricingEvidence(first, identity);
    if (!loaded.ok) throw new Error(loaded.reason);
    expect(loaded.value).toEqual(first);
    expect(loaded.value).not.toBe(first);
    expect(loaded.value.policy).not.toBe(first.policy);
  });

  it('reconstructs historical direct rates instead of trusting current catalog or stored rates', () => {
    const original = evidence();
    if (original.kind !== 'catalog-bound') throw new Error('Expected direct policy');
    const entry = capabilityTable.get(request.model)!;
    const pricing = entry.pricing;
    try {
      entry.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: 1 }] }] };
      expect(validateGenerationPricingEvidence(original, identity).ok).toBe(true);
      expect(createGenerationPricingEvidence(identity, request).ok).toBe(false);
    } finally {
      entry.pricing = pricing;
    }
    expect(
      validateGenerationPricingEvidence(
        { ...original, policy: { ...original.policy, inputUsdPerMillion: 0 } },
        identity,
      ).ok,
    ).toBe(false);
  });

  it('stores and reconstructs proxy estimate rates without treating them as billing', () => {
    const proxy = evidence({ provider: 'litellm', model: 'openai/gpt-6-astra' });
    if (proxy.kind !== 'proxy-estimate') throw new Error('Expected proxy estimate');
    expect(validateGenerationPricingEvidence(proxy, identity).ok).toBe(true);
    expect(
      validateGenerationPricingEvidence(
        { ...proxy, rates: { ...proxy.rates, inputUsdPerMillion: 0 } },
        identity,
      ).ok,
    ).toBe(false);
    expect(
      validateGenerationPricingEvidence({ ...proxy, rates: { ...proxy.rates, extra: 1 } }, identity)
        .ok,
    ).toBe(false);
    const entry = capabilityTable.get('gpt-6-astra')!;
    const pricing = entry.pricing;
    try {
      entry.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: 1 }] }] };
      expect(validateGenerationPricingEvidence(proxy, identity).ok).toBe(true);
      expect(
        createGenerationPricingEvidence(identity, {
          ...request,
          provider: 'litellm',
          model: 'openai/gpt-6-astra',
        }).ok,
      ).toBe(false);
    } finally {
      entry.pricing = pricing;
    }
    expect(
      createGenerationPricingEvidence(identity, {
        ...request,
        provider: 'litellm',
        validThrough: '2026-11-16',
      }).ok,
    ).toBe(false);
    expect(
      createGenerationPricingEvidence(identity, {
        ...request,
        validThrough: '2026-11-16',
      }).ok,
    ).toBe(false);
  });

  it('fails closed for malformed, noncanonical and mismatched evidence', () => {
    const original = evidence();
    const accessor = Object.defineProperty({ ...original }, 'rootId', {
      enumerable: true,
      get: () => 'root',
    });
    for (const invalid of [
      null,
      [],
      {},
      { ...original, version: 'generation-pricing-v2' },
      { ...original, kind: 'proxy-estimate' },
      { ...original, extra: true },
      { ...original, generation: 0 },
      { ...original, generation: Number.MAX_SAFE_INTEGER + 1 },
      accessor,
      { ...original, policy: { ...original.policy, extra: true } },
    ]) {
      expect(validateGenerationPricingEvidence(invalid, identity).ok).toBe(false);
    }
    expect(validateGenerationPricingEvidence(original, { rootId: '', generation: 1 }).ok).toBe(
      false,
    );
    expect(createGenerationPricingEvidence({ rootId: 'root', generation: 0 }, request).ok).toBe(
      false,
    );
    expect(createGenerationPricingEvidence(identity, { ...request, model: 'missing' }).ok).toBe(
      false,
    );
  });
});
