import type { GenerationPricingCostContext } from '../types/generation-pricing-cost.js';
import type { StrictV2Event } from '../types/strict-v2-history.js';
import { strictV2Decode } from '../types/strict-v2-canonical.js';
import {
  strictV2DispatchAmount,
  validStrictV2DirectDispatchBound,
  validStrictV2ProxyDispatchEstimate,
} from '../types/strict-v2-dispatch.js';
import { validateGenerationPricingEvidence } from './generation-pricing-evidence.js';
import { estimateHistoricalStrictV2Pricing } from './strict-v2-pricing.js';
import { pricingDay } from './strict-v2-pricing-schedules.js';

/** Proxy estimates scale the input part separately, so allow rounding in the last places. */
const PROXY_ESTIMATE_TOLERANCE = 1e-9;

export interface GenerationPricingDispatchContext extends GenerationPricingCostContext {
  readonly date: string;
  readonly capUsd: number;
  readonly spendUsd: number;
}

function validContext(context: GenerationPricingDispatchContext): boolean {
  const { rootId, generation, record, marker, date, capUsd, spendUsd } = context;
  return (
    !!record &&
    !!marker &&
    record.rootId === rootId &&
    record.generation === generation &&
    marker.rootId === rootId &&
    marker.generation === generation &&
    marker.evidenceSha256 === record.evidence?.sha256 &&
    Number.isFinite(capUsd) &&
    capUsd > 0 &&
    Number.isFinite(spendUsd) &&
    spendUsd >= 0 &&
    pricingDay(date) !== undefined
  );
}

/**
 * Checks one replayed dispatch or cap refusal against its marked generation policy.
 * The caller must independently verify the event, generation, date, prior spend,
 * cap and replay ordering. This also applies to a dispatch without a success yet.
 * It does not prove request token limits, provider billing, or authorize dispatch.
 */
export function validGenerationPricingDispatch(
  context: GenerationPricingDispatchContext,
  event: Extract<StrictV2Event, { type: 'dispatch' | 'cap_refusal' }>,
): boolean {
  try {
    const { rootId, generation, record, date, capUsd, spendUsd } = context;
    if (
      !validContext(context) ||
      !event ||
      (event.type !== 'dispatch' && event.type !== 'cap_refusal')
    )
      return false;
    const validated = validateGenerationPricingEvidence(strictV2Decode(record.evidence), {
      rootId,
      generation,
    });
    if (!validated.ok) return false;
    const evidence = validated.value;
    const policy = evidence.policy;
    if (
      policy.provider !== context.provider ||
      policy.model !== context.model ||
      date < policy.validFrom ||
      date > policy.validThrough
    )
      return false;
    // A dispatch reserves its prompt's input bound plus the full output limit, so at dispatch
    // only the output part is checkable; the cost replay checks the observed input.
    const bound = event.bound;
    let minimum: number;
    if (evidence.kind === 'catalog-bound') {
      if (!validStrictV2DirectDispatchBound(bound)) return false;
      const estimate = estimateHistoricalStrictV2Pricing(evidence.policy, {
        inputTokens: 0,
        outputTokens: policy.maxOutputTokens,
        date,
      });
      if (!estimate.ok) return false;
      minimum = estimate.value.costUsd;
    } else {
      if (!validStrictV2ProxyDispatchEstimate(bound)) return false;
      minimum =
        ((policy.maxOutputTokens * evidence.rates.outputUsdPerMillion) / 1_000_000) *
        (1 - PROXY_ESTIMATE_TOLERANCE);
    }
    if (!bound || !Number.isFinite(minimum) || strictV2DispatchAmount(bound) < minimum)
      return false;
    const amount = strictV2DispatchAmount(bound);
    const refused = spendUsd >= capUsd || amount > capUsd - spendUsd || spendUsd + amount > capUsd;
    return event.type === 'cap_refusal' ? refused : !refused;
  } catch {
    return false;
  }
}
