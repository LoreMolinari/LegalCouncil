import { capabilityTable } from './providers/models.js';
import { calculateCallCost } from './providers/cost.js';
import type { ModelEntry } from './providers/types.js';
import { retainedStrictV2CatalogEntries } from './strict-v2-pricing-history-catalog.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import {
  pricingDay as day,
  pricingTokenCount as count,
  pricingRate as rate,
  pricingSourceValid as sourceValid,
  selectPricingSchedules as selectSchedules,
  maxPricingRates as maxRates,
} from './strict-v2-pricing-schedules.js';

export interface StrictV2PricingPolicy {
  readonly version: 'catalog-bound-v1';
  readonly provider: 'openai' | 'anthropic';
  readonly model: string;
  readonly verifiedOn: string;
  readonly sourceUrls: readonly string[];
  readonly validFrom: string;
  readonly validThrough: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly inputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
  readonly cacheMode: 'included-in-input-no-storage';
}

export interface StrictV2ProxyPricingPolicy {
  readonly version: 'proxy-estimate-v1';
  readonly provider: 'litellm';
  readonly model: string;
  readonly validFrom: string;
  readonly validThrough: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly cacheMode: 'included-in-input-no-storage';
}

export type StrictV2BoundedPricingPolicy = StrictV2PricingPolicy | StrictV2ProxyPricingPolicy;

type StrictV2PricingResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

export interface StrictV2PricingRequest {
  readonly provider: string;
  readonly model: string;
  readonly validFrom: string;
  readonly validThrough: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly cacheMode: 'included-in-input-no-storage';
}

/** Longest a frozen policy may extend past its catalog verification date. */
export const STRICT_V2_PRICING_MAX_AGE_DAYS = 90;
const MILLION = 1_000_000;

/** Builds a detached local policy, not authority to dispatch or proof of provider billing. */
export function freezeStrictV2Pricing(
  request: StrictV2PricingRequest,
): StrictV2PricingResult<StrictV2PricingPolicy> {
  return freezePricingFromEntry(request, capabilityTable.get(request?.model));
}

function freezePricingFromEntry(
  request: StrictV2PricingRequest,
  entry: ModelEntry | undefined,
): StrictV2PricingResult<StrictV2PricingPolicy> {
  if (!request || typeof request !== 'object' || Array.isArray(request))
    return { ok: false, reason: 'Invalid bounded pricing request' };
  const start = day(request.validFrom);
  const end = day(request.validThrough);
  if (
    start === undefined ||
    end === undefined ||
    end < start ||
    !count(request.maxInputTokens) ||
    !count(request.maxOutputTokens) ||
    request.maxInputTokens === 0 ||
    request.maxOutputTokens === 0 ||
    request.cacheMode !== 'included-in-input-no-storage'
  )
    return { ok: false, reason: 'Invalid bounded pricing request' };
  if (request.provider !== 'openai' && request.provider !== 'anthropic')
    return { ok: false, reason: 'Provider pricing is not supported' };
  if (!entry || entry.id !== request.model || entry.provider !== request.provider)
    return { ok: false, reason: 'Exact provider and model are required' };
  if (!sourceValid(entry)) return { ok: false, reason: 'Pricing provenance is invalid or stale' };
  const verified = day(entry.pricingProvenance.verifiedOn);
  if (verified === undefined || verified > start || end - verified > STRICT_V2_PRICING_MAX_AGE_DAYS)
    return { ok: false, reason: 'Pricing provenance is invalid or stale' };
  const schedules = selectSchedules(entry, start, end);
  if (!schedules) return { ok: false, reason: 'Catalog pricing is incomplete or invalid' };
  const [inputUsdPerMillion, outputUsdPerMillion] = maxRates(schedules, request.maxInputTokens);
  const value: StrictV2PricingPolicy = Object.freeze({
    version: 'catalog-bound-v1',
    provider: request.provider,
    model: entry.id,
    verifiedOn: entry.pricingProvenance.verifiedOn,
    sourceUrls: Object.freeze([...entry.pricingProvenance.sourceUrls]),
    validFrom: request.validFrom,
    validThrough: request.validThrough,
    maxInputTokens: request.maxInputTokens,
    maxOutputTokens: request.maxOutputTokens,
    inputUsdPerMillion,
    outputUsdPerMillion,
    cacheMode: request.cacheMode,
  });
  return { ok: true, value };
}

/** Reconstructs all policy fields from the current catalog, rejecting additions or tampering. */
export function verifyStrictV2Pricing(value: unknown): value is StrictV2PricingPolicy {
  return verifyPricingFrom(value, (model) => [capabilityTable.get(model)]);
}

export function verifyHistoricalStrictV2Pricing(value: unknown): value is StrictV2PricingPolicy {
  return verifyPricingFrom(value, retainedStrictV2CatalogEntries);
}

function verifyPricingFrom(
  value: unknown,
  entries: (model: string) => readonly (ModelEntry | undefined)[],
): value is StrictV2PricingPolicy {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const candidate = value as StrictV2PricingPolicy;
    const request = {
      provider: candidate.provider,
      model: candidate.model,
      validFrom: candidate.validFrom,
      validThrough: candidate.validThrough,
      maxInputTokens: candidate.maxInputTokens,
      maxOutputTokens: candidate.maxOutputTokens,
      cacheMode: candidate.cacheMode,
    };
    return entries(candidate.model).some((entry) => {
      const expected = freezePricingFromEntry(request, entry);
      return expected.ok && strictV2Encode(candidate).json === strictV2Encode(expected.value).json;
    });
  } catch {
    return false;
  }
}

/**
 * Freezes only inputs to the MVP proxy estimate. A proxy alias, routing, retries,
 * cache storage and extra charges are not described by the local catalog.
 */
export function freezeStrictV2ProxyPricing(
  request: StrictV2PricingRequest,
): StrictV2PricingResult<StrictV2ProxyPricingPolicy> {
  const start = day(request?.validFrom);
  const end = day(request?.validThrough);
  if (
    !request ||
    request.provider !== 'litellm' ||
    typeof request.model !== 'string' ||
    !request.model.trim() ||
    request.model !== request.model.trim() ||
    request.model.length > 512 ||
    start === undefined ||
    end === undefined ||
    end < start ||
    !count(request.maxInputTokens) ||
    !count(request.maxOutputTokens) ||
    request.maxInputTokens === 0 ||
    request.maxOutputTokens === 0 ||
    request.cacheMode !== 'included-in-input-no-storage'
  )
    return { ok: false, reason: 'Invalid proxy pricing estimate request' };
  return {
    ok: true,
    value: Object.freeze({
      version: 'proxy-estimate-v1',
      provider: 'litellm',
      model: request.model,
      validFrom: request.validFrom,
      validThrough: request.validThrough,
      maxInputTokens: request.maxInputTokens,
      maxOutputTokens: request.maxOutputTokens,
      cacheMode: request.cacheMode,
    }),
  };
}

export function verifyStrictV2ProxyPricing(value: unknown): value is StrictV2ProxyPricingPolicy {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const candidate = value as StrictV2ProxyPricingPolicy;
    const expected = freezeStrictV2ProxyPricing(candidate);
    return expected.ok && strictV2Encode(candidate).json === strictV2Encode(expected.value).json;
  } catch {
    return false;
  }
}

/**
 * MVP catalog estimate for `inputTokens` (by default the full input limit) plus the full output
 * limit, at the rates of the band that limit selects. It is not a proxy charge bound: the proxy
 * may use another model, add charges or retry independently.
 */
export function estimateStrictV2ProxyPricing(
  policy: StrictV2ProxyPricingPolicy,
  date: string,
  inputTokens: number = policy?.maxInputTokens,
): StrictV2PricingResult<{ readonly costUsd: number; readonly costComplete: false }> {
  if (
    !verifyStrictV2ProxyPricing(policy) ||
    day(date) === undefined ||
    date < policy.validFrom ||
    date > policy.validThrough ||
    !count(inputTokens) ||
    inputTokens > policy.maxInputTokens
  )
    return { ok: false, reason: 'Proxy estimate is outside the frozen policy' };
  try {
    const limit = calculateCallCost({
      modelId: policy.model,
      pricingDate: date,
      usage: {
        inputTokens: policy.maxInputTokens,
        outputTokens: policy.maxOutputTokens,
        source: 'estimate',
      },
    });
    const cost =
      inputTokens === policy.maxInputTokens
        ? limit.totalCost
        : (limit.inputCost * inputTokens) / policy.maxInputTokens + limit.outputCost;
    return Number.isFinite(cost) && cost >= 0
      ? { ok: true, value: { costUsd: cost, costComplete: false } }
      : { ok: false, reason: 'Proxy estimate is invalid' };
  } catch {
    return { ok: false, reason: 'Proxy estimate is unavailable' };
  }
}

/**
 * Assumes provider input includes every billed read/write token exactly once, no storage
 * or other charges occur, and the provider's counts and catalog prices are applicable.
 * The pricing helper alone leaves costComplete false because it cannot validate
 * response completion. A transport may mark a validated observed-usage estimate
 * complete; neither result reconciles an invoice.
 */
export function estimateStrictV2Pricing(
  policy: StrictV2PricingPolicy,
  usage: { readonly inputTokens: number; readonly outputTokens: number; readonly date: string },
): StrictV2PricingResult<{ readonly costUsd: number; readonly costComplete: false }> {
  return estimatePricing(policy, usage, verifyStrictV2Pricing);
}

export function estimateHistoricalStrictV2Pricing(
  policy: StrictV2PricingPolicy,
  usage: { readonly inputTokens: number; readonly outputTokens: number; readonly date: string },
): StrictV2PricingResult<{ readonly costUsd: number; readonly costComplete: false }> {
  return estimatePricing(policy, usage, verifyHistoricalStrictV2Pricing);
}

function estimatePricing(
  policy: StrictV2PricingPolicy,
  usage: { readonly inputTokens: number; readonly outputTokens: number; readonly date: string },
  verify: (value: unknown) => value is StrictV2PricingPolicy,
): StrictV2PricingResult<{ readonly costUsd: number; readonly costComplete: false }> {
  const usageDay = day(usage.date);
  const from = day(policy.validFrom);
  const through = day(policy.validThrough);
  if (
    !verify(policy) ||
    usageDay === undefined ||
    from === undefined ||
    through === undefined ||
    usageDay < from ||
    usageDay > through ||
    !count(usage.inputTokens) ||
    !count(usage.outputTokens) ||
    usage.inputTokens > policy.maxInputTokens ||
    usage.outputTokens > policy.maxOutputTokens ||
    !rate(policy.inputUsdPerMillion) ||
    !rate(policy.outputUsdPerMillion) ||
    policy.version !== 'catalog-bound-v1' ||
    policy.cacheMode !== 'included-in-input-no-storage'
  )
    return { ok: false, reason: 'Usage is outside the frozen policy' };
  const input = usage.inputTokens * policy.inputUsdPerMillion;
  const output = usage.outputTokens * policy.outputUsdPerMillion;
  const raw = (input + output) / MILLION;
  const hasCharge =
    (usage.inputTokens > 0 && policy.inputUsdPerMillion > 0) ||
    (usage.outputTokens > 0 && policy.outputUsdPerMillion > 0);
  const costUsd = hasCharge ? raw * (1 + 4 * Number.EPSILON) + Number.MIN_VALUE : 0;
  return Number.isFinite(costUsd)
    ? { ok: true, value: { costUsd, costComplete: false } }
    : { ok: false, reason: 'Cost is not finite' };
}

/**
 * Prices `inputTokens` (by default the full frozen input limit) plus the full output limit at
 * the frozen rates. This is a bound only if the input count has independently been established
 * for the actual request and all billed usage satisfies the assumptions of
 * estimateStrictV2Pricing.
 */
export function boundStrictV2Pricing(
  policy: StrictV2PricingPolicy,
  date: string,
  inputTokens: number = policy?.maxInputTokens,
): StrictV2PricingResult<{ readonly costUsd: number; readonly costComplete: false }> {
  if (!verifyStrictV2Pricing(policy)) return { ok: false, reason: 'Invalid frozen pricing policy' };
  return estimateStrictV2Pricing(policy, {
    inputTokens,
    outputTokens: policy.maxOutputTokens,
    date,
  });
}
