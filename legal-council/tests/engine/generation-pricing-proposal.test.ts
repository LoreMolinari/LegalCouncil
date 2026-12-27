import { describe, expect, it } from 'vitest';
import { capabilityTable } from '../../src/engine/providers/models.js';
import { proposeGenerationPricing } from '../../src/engine/generation-pricing-proposal.js';
import { createGenerationPricingEvidence } from '../../src/engine/generation-pricing-evidence.js';
import type { RunSnapshot } from '../../src/types/run-store.js';
import { strictV2Decode } from '../../src/types/strict-v2-canonical.js';

const date = '2026-11-15';
const baseToken = 'a'.repeat(64);

function fixture(provider: 'openai' | 'litellm' = 'openai'): RunSnapshot {
  const model = provider === 'openai' ? 'gpt-6-astra' : 'openai/gpt-6-astra';
  const evidence = createGenerationPricingEvidence(
    { rootId: 'root', generation: 1 },
    {
      provider,
      model,
      validFrom: date,
      validThrough: date,
      maxInputTokens: 300_000,
      maxOutputTokens: 10_000,
      cacheMode: 'included-in-input-no-storage',
    },
  );
  if (!evidence.ok) throw new Error(evidence.reason);
  return {
    root: { id: 'root' },
    provider: { provider, model, maxTokens: 10_000 },
    pricing: { policy: evidence.value.policy },
  } as unknown as RunSnapshot;
}

describe('generation pricing preview proposal', () => {
  it.each(['openai', 'litellm'] as const)(
    'binds fresh %s pricing to the prior preview and generation',
    (provider) => {
      const snapshot = fixture(provider);
      const proposal = proposeGenerationPricing(snapshot, 'root', 2, baseToken, date);
      expect(proposal.ok).toBe(true);
      if (!proposal.ok) throw new Error(proposal.reason);
      expect(strictV2Decode(proposal.evidence)).toMatchObject({
        rootId: 'root',
        generation: 2,
        policy: { provider, model: snapshot.provider.model, validFrom: date, validThrough: date },
      });
      expect(proposeGenerationPricing(snapshot, 'root', 2, baseToken, date)).toEqual(proposal);
      for (const changed of [
        proposeGenerationPricing(snapshot, 'root', 3, baseToken, date),
        proposeGenerationPricing(snapshot, 'root', 2, 'b'.repeat(64), date),
        proposeGenerationPricing(snapshot, 'root', 2, baseToken, '2026-11-16'),
      ]) {
        expect(changed.ok).toBe(true);
        if (changed.ok) expect(changed.previewToken).not.toBe(proposal.previewToken);
      }
    },
  );

  it('rejects mismatched identities, malformed inputs, and changed current pricing', () => {
    const snapshot = fixture();
    expect(proposeGenerationPricing(snapshot, 'other', 2, baseToken, date).ok).toBe(false);
    expect(proposeGenerationPricing(snapshot, 'root', 1, baseToken, date).ok).toBe(false);
    expect(proposeGenerationPricing(snapshot, 'root', 2, 'invalid', date).ok).toBe(false);
    expect(proposeGenerationPricing(snapshot, 'root', 2, baseToken, '2026-02-30').ok).toBe(false);
    expect(
      proposeGenerationPricing(
        { ...snapshot, provider: { ...snapshot.provider, maxTokens: 1 } },
        'root',
        2,
        baseToken,
        date,
      ).ok,
    ).toBe(false);
    const entry = capabilityTable.get('gpt-6-astra')!;
    const pricing = entry.pricing;
    try {
      entry.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: 1 }] }] };
      expect(proposeGenerationPricing(snapshot, 'root', 2, baseToken, date).ok).toBe(false);
    } finally {
      entry.pricing = pricing;
    }
  });
});
