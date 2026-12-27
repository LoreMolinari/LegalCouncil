import type {
  GenerationPricingEvidence,
  GenerationPricingIdentity,
} from '../types/generation-pricing-evidence.js';
import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';
import {
  freezeStrictV2Pricing,
  freezeStrictV2ProxyPricing,
  verifyHistoricalStrictV2Pricing,
  verifyStrictV2Pricing,
  verifyStrictV2ProxyPricing,
  type StrictV2PricingRequest,
} from './strict-v2-pricing.js';
import { calculateCallCost } from './providers/cost.js';
import {
  historicalStrictV2ProxyRates,
  verifyHistoricalStrictV2ProxyRates,
} from './strict-v2-proxy-pricing-history.js';

type Result<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

function validIdentity(identity: GenerationPricingIdentity): boolean {
  return (
    typeof identity.rootId === 'string' &&
    identity.rootId.length > 0 &&
    Number.isSafeInteger(identity.generation) &&
    identity.generation > 0
  );
}

function parseProxyRates(
  value: unknown,
): { readonly inputUsdPerMillion: number; readonly outputUsdPerMillion: number } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (Object.keys(value).sort().join(',') !== 'inputUsdPerMillion,outputUsdPerMillion') {
    return undefined;
  }
  const { inputUsdPerMillion, outputUsdPerMillion } = value as {
    inputUsdPerMillion: unknown;
    outputUsdPerMillion: unknown;
  };
  if (typeof inputUsdPerMillion !== 'number' || typeof outputUsdPerMillion !== 'number') {
    return undefined;
  }
  return { inputUsdPerMillion, outputUsdPerMillion };
}

/**
 * Validates repository evidence against the expected row identity and retained
 * pricing revisions. A matching local revision is not provider authentication.
 */
export function validateGenerationPricingEvidence(
  value: unknown,
  expected: GenerationPricingIdentity,
): Result<GenerationPricingEvidence> {
  try {
    if (!validIdentity(expected)) throw new Error();
    const detached = strictV2Decode(strictV2Encode(value));
    if (!detached || typeof detached !== 'object' || Array.isArray(detached)) throw new Error();
    const candidate = detached as Record<string, unknown>;
    if (
      candidate.version !== 'generation-pricing-v1' ||
      candidate.rootId !== expected.rootId ||
      candidate.generation !== expected.generation
    )
      throw new Error();
    if (candidate.kind === 'catalog-bound') {
      if (
        Object.keys(candidate).sort().join(',') !== 'generation,kind,policy,rootId,version' ||
        !verifyHistoricalStrictV2Pricing(candidate.policy) ||
        candidate.policy.validFrom !== candidate.policy.validThrough
      )
        throw new Error();
      return {
        ok: true,
        value: {
          version: 'generation-pricing-v1',
          rootId: expected.rootId,
          generation: expected.generation,
          kind: 'catalog-bound',
          policy: candidate.policy,
        },
      };
    }
    const rates = parseProxyRates(candidate.rates);
    if (
      candidate.kind !== 'proxy-estimate' ||
      Object.keys(candidate).sort().join(',') !== 'generation,kind,policy,rates,rootId,version' ||
      !verifyStrictV2ProxyPricing(candidate.policy) ||
      candidate.policy.validFrom !== candidate.policy.validThrough ||
      !rates ||
      !verifyHistoricalStrictV2ProxyRates(candidate.policy, rates)
    )
      throw new Error();
    return {
      ok: true,
      value: {
        version: 'generation-pricing-v1',
        rootId: expected.rootId,
        generation: expected.generation,
        kind: 'proxy-estimate',
        policy: candidate.policy,
        rates,
      },
    };
  } catch {
    return { ok: false, reason: 'Invalid or unavailable generation pricing evidence' };
  }
}

/**
 * Freezes a current local policy only when its historical reconstruction agrees.
 * This does not authorize dispatch, establish proxy routing, or prove billing.
 */
export function createGenerationPricingEvidence(
  identity: GenerationPricingIdentity,
  request: StrictV2PricingRequest,
): Result<GenerationPricingEvidence> {
  try {
    if (!validIdentity(identity)) throw new Error();
    if (request.provider === 'litellm') {
      const policy = freezeStrictV2ProxyPricing(request);
      if (!policy.ok) throw new Error();
      if (policy.value.validFrom !== policy.value.validThrough) throw new Error();
      const rates = historicalStrictV2ProxyRates(policy.value);
      if (!rates) throw new Error();
      const current = calculateCallCost({
        modelId: policy.value.model,
        pricingDate: policy.value.validFrom,
        usage: {
          inputTokens: policy.value.maxInputTokens,
          outputTokens: 1_000_000,
          source: 'estimate',
        },
      });
      if (
        (current.inputCost * 1_000_000) / policy.value.maxInputTokens !==
          rates.inputUsdPerMillion ||
        current.outputCost !== rates.outputUsdPerMillion
      )
        throw new Error();
      return validateGenerationPricingEvidence(
        {
          version: 'generation-pricing-v1',
          ...identity,
          kind: 'proxy-estimate',
          policy: policy.value,
          rates,
        },
        identity,
      );
    }
    const policy = freezeStrictV2Pricing(request);
    if (!policy.ok || !verifyStrictV2Pricing(policy.value)) throw new Error();
    return validateGenerationPricingEvidence(
      {
        version: 'generation-pricing-v1',
        ...identity,
        kind: 'catalog-bound',
        policy: policy.value,
      },
      identity,
    );
  } catch {
    return { ok: false, reason: 'Generation pricing evidence unavailable' };
  }
}
