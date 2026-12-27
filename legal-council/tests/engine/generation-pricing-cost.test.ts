import { describe, expect, it } from 'vitest';
import { createGenerationPricingEvidence } from '../../src/engine/generation-pricing-evidence.js';
import { validGenerationPricingCall } from '../../src/engine/generation-pricing-cost.js';
import { estimateHistoricalStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type {
  GenerationPricingCall,
  GenerationPricingCostContext,
} from '../../src/types/generation-pricing-cost.js';
import type { StrictV2PricingRequest } from '../../src/engine/strict-v2-pricing.js';

const request: StrictV2PricingRequest = {
  provider: 'openai',
  model: 'gpt-6-astra',
  validFrom: '2026-11-15',
  validThrough: '2026-11-15',
  maxInputTokens: 300_000,
  maxOutputTokens: 10_000,
  cacheMode: 'included-in-input-no-storage',
};

function fixture(generation: number, changes: Partial<StrictV2PricingRequest> = {}) {
  const settings = { ...request, ...changes };
  const identity = { rootId: 'root', generation };
  const result = createGenerationPricingEvidence(identity, settings);
  if (!result.ok) throw new Error(result.reason);
  const evidence = result.value;
  const encoded = strictV2Encode(evidence);
  const context: GenerationPricingCostContext = {
    ...identity,
    provider: settings.provider,
    model: settings.model,
    record: { ...identity, evidence: encoded },
    marker: { ...identity, evidenceSha256: encoded.sha256 },
  };
  const usage = { inputTokens: 100, outputTokens: 50, date: settings.validFrom };
  let costUsd: number;
  let bound: GenerationPricingCall['bound'];
  if (evidence.kind === 'catalog-bound') {
    const observed = estimateHistoricalStrictV2Pricing(evidence.policy, usage);
    const maximum = estimateHistoricalStrictV2Pricing(evidence.policy, {
      inputTokens: settings.maxInputTokens,
      outputTokens: settings.maxOutputTokens,
      date: settings.validFrom,
    });
    if (!observed.ok || !maximum.ok) throw new Error('Pricing unavailable');
    costUsd = observed.value.costUsd;
    bound = {
      version: 'strict-dispatch-bound-v1',
      bodySha256: 'a'.repeat(64),
      requestBytes: 100,
      costUpperBoundUsd: maximum.value.costUsd,
    };
  } else {
    costUsd =
      (usage.inputTokens * evidence.rates.inputUsdPerMillion +
        usage.outputTokens * evidence.rates.outputUsdPerMillion) /
      1_000_000;
    bound = {
      version: 'strict-dispatch-proxy-estimate-v1',
      bodySha256: 'a'.repeat(64),
      requestBytes: 100,
      proxyCostEstimateUsd:
        (settings.maxInputTokens * evidence.rates.inputUsdPerMillion) / 1_000_000 +
        (settings.maxOutputTokens * evidence.rates.outputUsdPerMillion) / 1_000_000,
    };
  }
  const call: GenerationPricingCall = {
    callId: 'call',
    childId: 'child',
    bound,
    cost: {
      id: 'call',
      runId: 'child',
      timestamp: `${settings.validFrom}T12:00:00Z`,
      provider: settings.provider,
      model: settings.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd,
    },
  };
  return { context, call };
}

function withBound(call: GenerationPricingCall, amount: number): GenerationPricingCall {
  return {
    ...call,
    bound:
      call.bound.version === 'strict-dispatch-bound-v1' ||
      call.bound.version === 'strict-dispatch-bound-v2'
        ? { ...call.bound, costUpperBoundUsd: amount }
        : { ...call.bound, proxyCostEstimateUsd: amount },
  };
}

describe('generation pricing call validation', () => {
  it('accepts a bound for the prompt input plus full output, and nothing smaller', () => {
    const direct = fixture(1);
    const policy = JSON.parse(direct.context.record.evidence.json).policy;
    const reserved = estimateHistoricalStrictV2Pricing(policy, {
      inputTokens: direct.call.cost.inputTokens,
      outputTokens: request.maxOutputTokens,
      date: request.validFrom,
    });
    if (!reserved.ok) throw new Error('Pricing unavailable');
    expect(validGenerationPricingCall(direct.context, direct.call)).toBe(true);
    expect(
      validGenerationPricingCall(direct.context, withBound(direct.call, reserved.value.costUsd)),
    ).toBe(true);
    expect(
      validGenerationPricingCall(
        direct.context,
        withBound(direct.call, reserved.value.costUsd * 0.99),
      ),
    ).toBe(false);

    const proxy = fixture(1, { provider: 'litellm' });
    const rates = JSON.parse(proxy.context.record.evidence.json).rates;
    const proxyReserved =
      (proxy.call.cost.inputTokens * rates.inputUsdPerMillion +
        request.maxOutputTokens * rates.outputUsdPerMillion) /
      1_000_000;
    expect(validGenerationPricingCall(proxy.context, proxy.call)).toBe(true);
    expect(validGenerationPricingCall(proxy.context, withBound(proxy.call, proxyReserved))).toBe(
      true,
    );
    expect(
      validGenerationPricingCall(proxy.context, withBound(proxy.call, proxyReserved * 0.99)),
    ).toBe(false);
  });

  it('uses the marked generation and its date rather than another generation', () => {
    const first = fixture(1);
    const second = fixture(2, { validFrom: '2026-11-16', validThrough: '2026-11-16' });
    expect(validGenerationPricingCall(first.context, first.call)).toBe(true);
    expect(validGenerationPricingCall(second.context, second.call)).toBe(true);
    expect(validGenerationPricingCall(first.context, second.call)).toBe(false);
    expect(validGenerationPricingCall(second.context, first.call)).toBe(false);
    expect(validGenerationPricingCall({ ...first.context, generation: 2 }, first.call)).toBe(false);
    expect(validGenerationPricingCall({ ...first.context, rootId: 'other' }, first.call)).toBe(
      false,
    );
    expect(
      validGenerationPricingCall({ ...second.context, record: first.context.record }, second.call),
    ).toBe(false);
  });

  it('rejects missing, altered, and mismatched evidence or markers', () => {
    const { context, call } = fixture(1);
    expect(validGenerationPricingCall({ ...context, provider: 'anthropic' }, call)).toBe(false);
    expect(validGenerationPricingCall({ ...context, model: 'other' }, call)).toBe(false);
    expect(
      validGenerationPricingCall(
        { ...context, marker: { ...context.marker, evidenceSha256: '0'.repeat(64) } },
        call,
      ),
    ).toBe(false);
    expect(
      validGenerationPricingCall(
        {
          ...context,
          record: { ...context.record, evidence: { ...context.record.evidence, json: '{}' } },
        },
        call,
      ),
    ).toBe(false);
    const altered = strictV2Encode({ ...strictV2DecodeEvidence(context), extra: true });
    expect(
      validGenerationPricingCall(
        {
          ...context,
          record: { ...context.record, evidence: altered },
          marker: { ...context.marker, evidenceSha256: altered.sha256 },
        },
        call,
      ),
    ).toBe(false);
  });

  it('requires a sufficient direct bound and a valid observed cost within it', () => {
    const { context, call } = fixture(1);
    if (call.bound.version !== 'strict-dispatch-bound-v1') throw new Error('Expected direct bound');
    const bound = call.bound;
    expect(
      validGenerationPricingCall(context, { ...call, bound: { ...bound, costUpperBoundUsd: 0 } }),
    ).toBe(false);
    expect(
      validGenerationPricingCall(context, { ...call, cost: { ...call.cost, costUsd: 0 } }),
    ).toBe(false);
    expect(
      validGenerationPricingCall(context, {
        ...call,
        cost: { ...call.cost, costUsd: bound.costUpperBoundUsd + 1 },
      }),
    ).toBe(false);
    expect(
      validGenerationPricingCall(context, {
        ...call,
        cost: { ...call.cost, inputTokens: 300_001 },
      }),
    ).toBe(false);
    expect(
      validGenerationPricingCall(context, {
        ...call,
        cost: { ...call.cost, timestamp: '2026-02-30T00:00:00Z' },
      }),
    ).toBe(false);
    expect(
      validGenerationPricingCall(context, { ...call, cost: { ...call.cost, id: 'other' } }),
    ).toBe(false);
    expect(
      validGenerationPricingCall(context, { ...call, bound: { ...bound, bodySha256: 'invalid' } }),
    ).toBe(false);
  });

  it('does not treat proxy estimates as a provider charge ceiling', () => {
    const { context, call } = fixture(1, { provider: 'litellm', model: 'openai/gpt-6-astra' });
    if (call.bound.version !== 'strict-dispatch-proxy-estimate-v1')
      throw new Error('Expected proxy estimate');
    expect(validGenerationPricingCall(context, call)).toBe(true);
    expect(
      validGenerationPricingCall(context, {
        ...call,
        cost: { ...call.cost, costUsd: call.bound.proxyCostEstimateUsd + 100 },
      }),
    ).toBe(true);
    expect(
      validGenerationPricingCall(context, {
        ...call,
        bound: { ...call.bound, proxyCostEstimateUsd: 0 },
      }),
    ).toBe(false);
    expect(
      validGenerationPricingCall(context, { ...call, cost: { ...call.cost, costUsd: 0 } }),
    ).toBe(false);
  });

  it.each([
    '2026-11-15',
    '2026-11-15garbage',
    '2026-11-15T99:99:99Z',
    '2026-11-15T24:00:00Z',
    '2026-11-15T23:30:00-02:00',
    '2026-11-15T12:00:00Ztrailing',
  ])('rejects invalid or non-UTC timestamps: %s', (timestamp) => {
    for (const settings of [{}, { provider: 'litellm', model: 'openai/gpt-6-astra' }]) {
      const { context, call } = fixture(1, settings);
      expect(
        validGenerationPricingCall(context, { ...call, cost: { ...call.cost, timestamp } }),
      ).toBe(false);
    }
  });

  it('accepts canonical UTC timestamps with milliseconds', () => {
    const { context, call } = fixture(1);
    expect(
      validGenerationPricingCall(context, {
        ...call,
        cost: { ...call.cost, timestamp: '2026-11-15T12:00:00.123Z' },
      }),
    ).toBe(true);
  });
});

function strictV2DecodeEvidence(context: GenerationPricingCostContext): Record<string, unknown> {
  return JSON.parse(context.record.evidence.json) as Record<string, unknown>;
}
