import type { GenerationPricingEvidence } from '../types/generation-pricing-evidence.js';
import type {
  GenerationPricingCall,
  GenerationPricingCostContext,
} from '../types/generation-pricing-cost.js';
import { strictV2Decode } from '../types/strict-v2-canonical.js';
import {
  validStrictV2DirectDispatchBound,
  validStrictV2ProxyDispatchEstimate,
} from '../types/strict-v2-dispatch.js';
import { validateGenerationPricingEvidence } from './generation-pricing-evidence.js';
import { estimateHistoricalStrictV2Pricing } from './strict-v2-pricing.js';
import { pricingDay } from './strict-v2-pricing-schedules.js';

function evidenceFor(context: GenerationPricingCostContext): GenerationPricingEvidence | undefined {
  const { rootId, generation, record, marker } = context;
  if (
    !record ||
    !marker ||
    record.rootId !== rootId ||
    record.generation !== generation ||
    marker.rootId !== rootId ||
    marker.generation !== generation ||
    marker.evidenceSha256 !== record.evidence?.sha256
  )
    return undefined;
  const validated = validateGenerationPricingEvidence(strictV2Decode(record.evidence), {
    rootId,
    generation,
  });
  if (
    !validated.ok ||
    validated.value.policy.provider !== context.provider ||
    validated.value.policy.model !== context.model
  )
    return undefined;
  return validated.value;
}

function validCallFields(
  context: GenerationPricingCostContext,
  call: GenerationPricingCall,
  evidence: GenerationPricingEvidence,
  date: string,
): boolean {
  const { cost } = call;
  const { policy } = evidence;
  const timestamp = cost.timestamp;
  const parsedTimestamp = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
  return (
    typeof call.callId === 'string' &&
    !!call.callId &&
    typeof call.childId === 'string' &&
    !!call.childId &&
    Object.keys(cost).sort().join(',') ===
      'costUsd,id,inputTokens,model,outputTokens,provider,runId,timestamp' &&
    cost.id === call.callId &&
    cost.runId === call.childId &&
    cost.provider === context.provider &&
    cost.model === context.model &&
    typeof timestamp === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(timestamp) &&
    Number.isFinite(parsedTimestamp) &&
    new Date(parsedTimestamp).toISOString() ===
      (timestamp.length === 20 ? timestamp.replace('Z', '.000Z') : timestamp) &&
    pricingDay(date) !== undefined &&
    date >= policy.validFrom &&
    date <= policy.validThrough &&
    Number.isSafeInteger(cost.inputTokens) &&
    cost.inputTokens >= 0 &&
    cost.inputTokens <= policy.maxInputTokens &&
    Number.isSafeInteger(cost.outputTokens) &&
    cost.outputTokens >= 0 &&
    cost.outputTokens <= policy.maxOutputTokens &&
    Number.isFinite(cost.costUsd) &&
    cost.costUsd >= 0
  );
}

/**
 * A dispatch reserved at least the observed input plus the full output limit. Workers price the
 * prompt's own input bound, which the response check holds above the observed input; older
 * histories reserved the policy's full input limit, which also satisfies this.
 */
function validDirectCall(
  evidence: Extract<GenerationPricingEvidence, { kind: 'catalog-bound' }>,
  call: GenerationPricingCall,
  date: string,
): boolean {
  const { cost, bound } = call;
  if (!validStrictV2DirectDispatchBound(bound)) return false;
  const minimum = estimateHistoricalStrictV2Pricing(evidence.policy, {
    inputTokens: cost.inputTokens,
    outputTokens: cost.outputTokens,
    date,
  });
  const reserved = estimateHistoricalStrictV2Pricing(evidence.policy, {
    inputTokens: cost.inputTokens,
    outputTokens: evidence.policy.maxOutputTokens,
    date,
  });
  return (
    minimum.ok &&
    reserved.ok &&
    bound.costUpperBoundUsd >= reserved.value.costUsd &&
    cost.costUsd >= minimum.value.costUsd &&
    cost.costUsd <= bound.costUpperBoundUsd
  );
}

/** Proxy estimates scale the input part separately, so allow rounding in the last places. */
const PROXY_ESTIMATE_TOLERANCE = 1e-9;

function validProxyCall(
  evidence: Extract<GenerationPricingEvidence, { kind: 'proxy-estimate' }>,
  call: GenerationPricingCall,
): boolean {
  const { cost, bound } = call;
  if (!validStrictV2ProxyDispatchEstimate(bound)) return false;
  const { inputUsdPerMillion, outputUsdPerMillion } = evidence.rates;
  const minimum =
    (cost.inputTokens * inputUsdPerMillion + cost.outputTokens * outputUsdPerMillion) / 1_000_000;
  const reserved =
    (cost.inputTokens * inputUsdPerMillion) / 1_000_000 +
    (evidence.policy.maxOutputTokens * outputUsdPerMillion) / 1_000_000;
  return (
    Number.isFinite(minimum) &&
    Number.isFinite(reserved) &&
    bound.proxyCostEstimateUsd * (1 + PROXY_ESTIMATE_TOLERANCE) >= reserved &&
    cost.costUsd >= minimum
  );
}

export function validGenerationPricingCall(
  context: GenerationPricingCostContext,
  call: GenerationPricingCall,
): boolean {
  try {
    const evidence = evidenceFor(context);
    if (!evidence || !call || !call.cost) return false;
    const date = typeof call.cost.timestamp === 'string' ? call.cost.timestamp.slice(0, 10) : '';
    if (!validCallFields(context, call, evidence, date)) return false;
    return evidence.kind === 'catalog-bound'
      ? validDirectCall(evidence, call, date)
      : validProxyCall(evidence, call);
  } catch {
    return false;
  }
}
