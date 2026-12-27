import { describe, expect, it } from 'vitest';
import {
  validGenerationPricingDispatch,
  type GenerationPricingDispatchContext,
} from '../../src/engine/generation-pricing-dispatch.js';
import { createGenerationPricingEvidence } from '../../src/engine/generation-pricing-evidence.js';
import { capabilityTable } from '../../src/engine/providers/models.js';
import {
  estimateHistoricalStrictV2Pricing,
  type StrictV2PricingRequest,
} from '../../src/engine/strict-v2-pricing.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { StrictV2DispatchBound } from '../../src/types/strict-v2-dispatch.js';
import type { StrictV2Event } from '../../src/types/strict-v2-history.js';

const request: StrictV2PricingRequest = {
  provider: 'openai',
  model: 'gpt-6-astra',
  validFrom: '2026-11-15',
  validThrough: '2026-11-15',
  maxInputTokens: 300_000,
  maxOutputTokens: 10_000,
  cacheMode: 'included-in-input-no-storage',
};

function fixture(changes: Partial<StrictV2PricingRequest> = {}, generation = 1) {
  const settings = { ...request, ...changes };
  const identity = { rootId: 'root', generation };
  const result = createGenerationPricingEvidence(identity, settings);
  if (!result.ok) throw new Error(result.reason);
  const evidence = result.value;
  const encoded = strictV2Encode(evidence);
  const context: GenerationPricingDispatchContext = {
    ...identity,
    provider: settings.provider,
    model: settings.model,
    record: { ...identity, evidence: encoded },
    marker: { ...identity, evidenceSha256: encoded.sha256 },
    date: settings.validFrom,
    capUsd: 100,
    spendUsd: 0,
  };
  let bound: StrictV2DispatchBound;
  if (evidence.kind === 'catalog-bound') {
    const maximum = estimateHistoricalStrictV2Pricing(evidence.policy, {
      inputTokens: settings.maxInputTokens,
      outputTokens: settings.maxOutputTokens,
      date: settings.validFrom,
    });
    if (!maximum.ok) throw new Error(maximum.reason);
    bound = {
      version: 'strict-dispatch-bound-v1',
      bodySha256: 'a'.repeat(64),
      requestBytes: 100,
      costUpperBoundUsd: maximum.value.costUsd,
    };
  } else {
    bound = {
      version: 'strict-dispatch-proxy-estimate-v1',
      bodySha256: 'a'.repeat(64),
      requestBytes: 100,
      proxyCostEstimateUsd:
        (settings.maxInputTokens * evidence.rates.inputUsdPerMillion) / 1_000_000 +
        (settings.maxOutputTokens * evidence.rates.outputUsdPerMillion) / 1_000_000,
    };
  }
  const dispatch: Extract<StrictV2Event, { type: 'dispatch' }> = {
    type: 'dispatch',
    childId: 'child',
    preRevision: 1,
    actorIndex: 0,
    callId: 'call',
    bound,
    checkpointSha256: 'b'.repeat(64),
  };
  const refusal: Extract<StrictV2Event, { type: 'cap_refusal' }> = {
    type: 'cap_refusal',
    childId: 'child',
    preRevision: 1,
    actorIndex: 0,
    bound,
    checkpointSha256: 'b'.repeat(64),
  };
  const amount =
    bound.version === 'strict-dispatch-bound-v1'
      ? bound.costUpperBoundUsd
      : bound.proxyCostEstimateUsd;
  return { context, dispatch, refusal, bound, amount, evidence };
}

describe('generation pricing dispatch replay', () => {
  it.each([{}, { provider: 'litellm', model: 'openai/gpt-6-astra' }])(
    'checks dispatch and refusal against the persisted cap: %o',
    (settings) => {
      const { context, dispatch, refusal, amount } = fixture(settings);
      expect(validGenerationPricingDispatch(context, dispatch)).toBe(true);
      expect(validGenerationPricingDispatch(context, refusal)).toBe(false);
      expect(validGenerationPricingDispatch({ ...context, capUsd: amount }, dispatch)).toBe(true);
      expect(validGenerationPricingDispatch({ ...context, capUsd: amount }, refusal)).toBe(false);
      expect(validGenerationPricingDispatch({ ...context, capUsd: amount / 2 }, dispatch)).toBe(
        false,
      );
      expect(validGenerationPricingDispatch({ ...context, capUsd: amount / 2 }, refusal)).toBe(
        true,
      );
      expect(validGenerationPricingDispatch({ ...context, spendUsd: 100 }, refusal)).toBe(true);
      expect(validGenerationPricingDispatch({ ...context, spendUsd: 100 }, dispatch)).toBe(false);
      expect(
        validGenerationPricingDispatch({ ...context, capUsd: amount + 1, spendUsd: 2 }, refusal),
      ).toBe(true);
    },
  );

  it('accepts a bound for a prompt below the input limit but not one below the full output', () => {
    const { context, dispatch, evidence } = fixture();
    const output = estimateHistoricalStrictV2Pricing(evidence.policy as never, {
      inputTokens: 0,
      outputTokens: request.maxOutputTokens,
      date: request.validFrom,
    });
    const prompt = estimateHistoricalStrictV2Pricing(evidence.policy as never, {
      inputTokens: 2_000,
      outputTokens: request.maxOutputTokens,
      date: request.validFrom,
    });
    if (!output.ok || !prompt.ok) throw new Error('Pricing unavailable');
    const sized = (amount: number) => ({
      ...dispatch,
      bound: { ...dispatch.bound, costUpperBoundUsd: amount } as StrictV2DispatchBound,
    });
    expect(validGenerationPricingDispatch(context, sized(prompt.value.costUsd))).toBe(true);
    expect(validGenerationPricingDispatch(context, sized(output.value.costUsd * 0.99))).toBe(false);
  });

  it('validates an in-flight dispatch without requiring a success or cost', () => {
    const { context, dispatch } = fixture();
    expect(validGenerationPricingDispatch(context, dispatch)).toBe(true);
    expect(validGenerationPricingDispatch(context, { ...dispatch, bound: undefined })).toBe(false);
  });

  it('rejects undersized, malformed, missing, and wrong-kind bounds for both events', () => {
    const direct = fixture();
    const proxy = fixture({ provider: 'litellm', model: 'openai/gpt-6-astra' });
    if (direct.bound.version !== 'strict-dispatch-bound-v1') throw new Error('Expected direct');
    if (proxy.bound.version !== 'strict-dispatch-proxy-estimate-v1')
      throw new Error('Expected proxy');
    for (const bound of [
      { ...direct.bound, costUpperBoundUsd: 0 },
      { ...direct.bound, bodySha256: 'invalid' },
      { ...direct.bound, requestBytes: 0 },
      { ...direct.bound, extra: true },
      proxy.bound,
      undefined,
    ]) {
      expect(validGenerationPricingDispatch(direct.context, { ...direct.dispatch, bound })).toBe(
        false,
      );
      expect(
        validGenerationPricingDispatch(
          { ...direct.context, capUsd: direct.amount / 2 },
          { ...direct.refusal, bound: bound as StrictV2DispatchBound },
        ),
      ).toBe(false);
    }
    expect(
      validGenerationPricingDispatch(proxy.context, {
        ...proxy.dispatch,
        bound: { ...proxy.bound, proxyCostEstimateUsd: 0 },
      }),
    ).toBe(false);
    expect(
      validGenerationPricingDispatch(proxy.context, { ...proxy.dispatch, bound: direct.bound }),
    ).toBe(false);
  });

  it('binds evidence and markers to the exact root, generation, provider, and model', () => {
    const first = fixture();
    const second = fixture({ validFrom: '2026-11-16', validThrough: '2026-11-16' }, 2);
    expect(validGenerationPricingDispatch(second.context, second.dispatch)).toBe(true);
    for (const context of [
      { ...first.context, rootId: 'other' },
      { ...first.context, generation: 2 },
      { ...first.context, provider: 'anthropic' },
      { ...first.context, model: 'other' },
      { ...first.context, record: second.context.record },
      { ...first.context, marker: second.context.marker },
      { ...first.context, marker: { ...first.context.marker, evidenceSha256: '0'.repeat(64) } },
      {
        ...first.context,
        record: {
          ...first.context.record,
          evidence: { ...first.context.record.evidence, json: '{}' },
        },
      },
    ]) {
      expect(validGenerationPricingDispatch(context, first.dispatch)).toBe(false);
    }
    const altered = strictV2Encode({ ...first.evidence, extra: true });
    expect(
      validGenerationPricingDispatch(
        {
          ...first.context,
          record: { ...first.context.record, evidence: altered },
          marker: { ...first.context.marker, evidenceSha256: altered.sha256 },
        },
        first.dispatch,
      ),
    ).toBe(false);
  });

  it('checks the independently supplied pricing day and numeric budget', () => {
    const { context, dispatch } = fixture();
    for (const date of ['2026-11-16', '2026-02-30', '2026-11-15T00:00:00Z', '']) {
      expect(validGenerationPricingDispatch({ ...context, date }, dispatch)).toBe(false);
    }
    for (const capUsd of [0, -1, Infinity, NaN]) {
      expect(validGenerationPricingDispatch({ ...context, capUsd }, dispatch)).toBe(false);
    }
    for (const spendUsd of [-1, Infinity, NaN]) {
      expect(validGenerationPricingDispatch({ ...context, spendUsd }, dispatch)).toBe(false);
    }
  });

  it.each([{}, { provider: 'litellm', model: 'openai/gpt-6-astra' }])(
    'uses retained rates when the current catalog changes: %o',
    (settings) => {
      const { context, dispatch } = fixture(settings);
      const entry = capabilityTable.get('gpt-6-astra')!;
      const pricing = entry.pricing;
      try {
        entry.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: 1 }] }] };
        expect(validGenerationPricingDispatch(context, dispatch)).toBe(true);
      } finally {
        entry.pricing = pricing;
      }
    },
  );
});
