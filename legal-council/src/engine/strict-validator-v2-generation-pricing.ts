import type { GenerationPricingCostContext } from '../types/generation-pricing-cost.js';
import type {
  GenerationPricingEvidenceMarker,
  GenerationPricingHistoryRecord,
} from '../types/generation-pricing-history.js';
import {
  validStrictV2DispatchBound,
  type StrictV2DispatchBound,
} from '../types/strict-v2-dispatch.js';
import type { StrictV2Event, StrictV2ReplayState } from '../types/strict-v2-history.js';
import { selectGenerationPricing } from './generation-pricing-selection.js';
import { pricingDay } from './strict-v2-pricing-schedules.js';
import type { StrictV2EventPricingContext } from './strict-validator-v2-replay.js';

/**
 * Experimental only: callers independently authenticate the journal, markers and
 * records. External dates must be verified against the exact journal entry; v1
 * bounds require one, while v2 bounds carry their own journal-bound date.
 */
export interface StrictV2GenerationPricingReplayContext {
  readonly records: readonly GenerationPricingHistoryRecord[];
  readonly markers: readonly GenerationPricingEvidenceMarker[];
  readonly dates: readonly {
    readonly operationId: string;
    readonly journalSha256: string;
    readonly date: string;
  }[];
  readonly verifyDate: (date: {
    readonly operationId: string;
    readonly journalSha256: string;
    readonly date: string;
  }) => boolean;
}

function insist(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid generation history');
}

function selectPricing(
  state: StrictV2ReplayState,
  pricing?: StrictV2GenerationPricingReplayContext,
): Map<number, GenerationPricingCostContext> {
  const selected = new Map<number, GenerationPricingCostContext>();
  if (pricing) {
    insist(
      Array.isArray(pricing.records) &&
        Array.isArray(pricing.markers) &&
        Array.isArray(pricing.dates) &&
        typeof pricing.verifyDate === 'function',
    );
    for (const record of pricing.records) {
      insist(record && !selected.has(record.generation));
      const markers = pricing.markers.filter((marker) => marker?.generation === record.generation);
      insist(markers.length === 1);
      const context = {
        rootId: state.snapshot.run.root.id,
        generation: record.generation,
        provider: state.snapshot.run.provider.provider,
        model: state.snapshot.run.provider.model,
        record,
        marker: markers[0],
      };
      const selection = selectGenerationPricing({ mode: 'generation', context });
      const snapshotPolicy = state.snapshot.pricing.policy;
      insist(
        selection.ok &&
          selection.mode === 'generation' &&
          snapshotPolicy &&
          selection.evidence.policy.maxInputTokens === snapshotPolicy.maxInputTokens &&
          selection.evidence.policy.maxOutputTokens === snapshotPolicy.maxOutputTokens &&
          selection.evidence.policy.maxOutputTokens === state.snapshot.run.provider.maxTokens &&
          selection.evidence.policy.cacheMode === snapshotPolicy.cacheMode,
      );
      selected.set(record.generation, context);
    }
    insist(pricing.markers.length === selected.size);
  }
  return selected;
}

function dispatchDate(
  bound: StrictV2DispatchBound,
  pricing: StrictV2GenerationPricingReplayContext,
  operationId: string,
  journalSha256: string,
  usedDates: Set<string>,
): string {
  const dates = pricing.dates.filter((item) => item?.operationId === operationId);
  const boundDate =
    bound.version === 'strict-dispatch-bound-v2' ||
    bound.version === 'strict-dispatch-proxy-estimate-v2'
      ? bound.pricingDate
      : undefined;
  insist(boundDate === undefined ? dates.length === 1 : dates.length <= 1);
  const externalDate = dates[0];
  if (externalDate) {
    insist(
      externalDate.journalSha256 === journalSha256 &&
        pricingDay(externalDate.date) !== undefined &&
        (boundDate === undefined || externalDate.date === boundDate) &&
        pricing.verifyDate(externalDate) === true,
    );
    usedDates.add(operationId);
  }
  const date = boundDate ?? externalDate?.date;
  insist(date !== undefined && pricingDay(date) !== undefined);
  return date;
}

export function createGenerationPricingReplay(
  state: StrictV2ReplayState,
  pricing?: StrictV2GenerationPricingReplayContext,
) {
  const selected = selectPricing(state, pricing);
  const calls = new Map<string, { bound: StrictV2DispatchBound; date: string }>();
  const usedDates = new Set<string>();

  function forEvent(
    event: StrictV2Event,
    generation: number,
    operationId: string,
    journalSha256: string,
  ): StrictV2EventPricingContext | undefined {
    const context = pricing ? selected.get(generation) : undefined;
    if (!context || !pricing) return undefined;
    if (event.type === 'dispatch' || event.type === 'cap_refusal') {
      const bound = event.bound;
      insist(validStrictV2DispatchBound(bound));
      const date = dispatchDate(bound, pricing, operationId, journalSha256, usedDates);
      if (event.type === 'dispatch') {
        calls.set(event.callId, { bound, date });
      }
      return { context, date };
    }
    if (event.type === 'success') {
      const dispatch = calls.get(event.callId);
      insist(dispatch);
      return { context, ...dispatch };
    }
    return undefined;
  }

  function finish(): void {
    if (pricing) {
      const firstMarked = Math.min(...selected.keys());
      insist(
        pricing.dates.length === usedDates.size &&
          [...selected.keys()].every((generation) =>
            state.attempts.some((attempt) => attempt.generation === generation),
          ) &&
          state.attempts.every(
            (attempt) => attempt.generation < firstMarked || selected.has(attempt.generation),
          ),
      );
    }
  }
  return { forEvent, finish };
}
