import type {
  StrictV2Call,
  StrictV2Event,
  StrictV2ReplayState,
} from '../types/strict-v2-history.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import type { GenerationPricingCostContext } from '../types/generation-pricing-cost.js';
import type { StrictV2DispatchBound } from '../types/strict-v2-dispatch.js';
import { validGenerationPricingCall } from './generation-pricing-cost.js';
import {
  estimateHistoricalStrictV2Pricing,
  verifyHistoricalStrictV2Pricing,
  verifyStrictV2ProxyPricing,
} from './strict-v2-pricing.js';

function policyCostValid(
  state: StrictV2ReplayState,
  cost: Extract<StrictV2Event, { type: 'success' }>['cost'],
): boolean {
  const price = state.snapshot.pricing;
  const provider = state.snapshot.run.provider;
  if (verifyStrictV2ProxyPricing(price.policy)) {
    const policy = price.policy;
    const estimate =
      (cost.inputTokens * price.inputUsdPerMillion +
        cost.outputTokens * price.outputUsdPerMillion) /
      1_000_000;
    const date = cost.timestamp.slice(0, 10);
    return (
      provider.provider === 'litellm' &&
      policy.model === provider.model &&
      date >= policy.validFrom &&
      date <= policy.validThrough &&
      cost.inputTokens <= policy.maxInputTokens &&
      cost.outputTokens <= policy.maxOutputTokens &&
      Number.isFinite(estimate) &&
      cost.costUsd >= estimate
    );
  }
  if (!verifyHistoricalStrictV2Pricing(price.policy)) return false;
  const estimated = estimateHistoricalStrictV2Pricing(price.policy, {
    inputTokens: cost.inputTokens,
    outputTokens: cost.outputTokens,
    date: cost.timestamp.slice(0, 10),
  });
  return estimated.ok && cost.costUsd >= estimated.value.costUsd;
}

function legacyReplayCostValid(
  state: StrictV2ReplayState,
  event: Extract<StrictV2Event, { type: 'success' }>,
): boolean {
  const cost = event.cost,
    price = state.snapshot.pricing,
    provider = state.snapshot.run.provider;
  const hasPolicy = 'policy' in price;
  return (
    strictV2Encode(Object.keys(cost).sort()).json ===
      strictV2Encode(
        [
          'id',
          'runId',
          'timestamp',
          'provider',
          'model',
          'inputTokens',
          'outputTokens',
          'costUsd',
        ].sort(),
      ).json &&
    cost.id === event.callId &&
    cost.runId === event.childId &&
    typeof cost.timestamp === 'string' &&
    !!cost.timestamp &&
    cost.provider === provider.provider &&
    cost.model === provider.model &&
    Number.isSafeInteger(cost.inputTokens) &&
    cost.inputTokens >= 0 &&
    cost.inputTokens <= 1e9 &&
    Number.isSafeInteger(cost.outputTokens) &&
    cost.outputTokens >= 0 &&
    cost.outputTokens <= 1e9 &&
    Number.isFinite(cost.costUsd) &&
    cost.costUsd >= 0 &&
    (hasPolicy
      ? policyCostValid(state, cost)
      : cost.costUsd ===
        (cost.inputTokens * price.inputUsdPerMillion +
          cost.outputTokens * price.outputUsdPerMillion) /
          1_000_000)
  );
}

export function strictV2ReplayCostValid(
  state: StrictV2ReplayState,
  event: Extract<StrictV2Event, { type: 'success' }>,
  generationPricing?: {
    context: GenerationPricingCostContext;
    bound: StrictV2DispatchBound;
    date: string;
  },
): boolean {
  if (!generationPricing) return legacyReplayCostValid(state, event);
  return (
    typeof event.cost?.timestamp === 'string' &&
    event.cost.timestamp.slice(0, 10) === generationPricing.date &&
    validGenerationPricingCall(generationPricing.context, {
      callId: event.callId,
      childId: event.childId,
      bound: generationPricing.bound,
      cost: event.cost,
    })
  );
}

export function replayHasUnsettledCalls(calls: StrictV2Call[]): boolean {
  return calls.some((c) => c.state !== 'committed');
}
