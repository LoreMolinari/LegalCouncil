import { capabilityTable, findModelEntry } from './providers/models.js';
import { pricingDay } from './strict-v2-pricing-schedules.js';
import { STRICT_V2_PRICING_MAX_AGE_DAYS } from './strict-v2-pricing.js';
import { STRICT_TURN_LIMIT } from './strict-worker-state.js';

/** Per-call provider timeout frozen into every configured strict snapshot. */
export const STRICT_PROVIDER_TIMEOUT_MS = 600_000;

/** Input-token limit frozen into every configured strict pricing policy. */
export const STRICT_MAX_INPUT_TOKENS = 300_000;

const DAY_MS = 86_400_000;

/** Longest a supervised run can take: its sub-runs execute serially, call by call. */
export function strictV2MaxRunDurationMs(run: {
  children: number;
  actorsPerTurn: number;
  callTimeoutMs: number;
}): number {
  return run.children * STRICT_TURN_LIMIT * run.actorsPerTurn * run.callTimeoutMs;
}

function dayString(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/**
 * A proxy run records spend at its launch-day catalog rates, so its window must end the day
 * before the model's next scheduled price change. Unknown models use catalog-wide maxima.
 */
function proxyScheduleEnd(model: string, start: number): number {
  const changes = (findModelEntry(model)?.pricing.schedules ?? [])
    .map((schedule) => pricingDay(schedule.effectiveOn))
    .filter((day): day is number => day !== undefined && day > start);
  return changes.length ? Math.min(...changes) - 1 : Infinity;
}

/**
 * Last UTC day a run frozen on `validFrom` may price calls. It covers the run's longest
 * possible duration, capped by the catalog provenance age that freezing accepts, so a
 * running run does not outlive its own policy merely by crossing midnight. A proxy window
 * also ends before the next catalog price change.
 */
export function strictV2PricingValidThrough(request: {
  provider: string;
  model: string;
  validFrom: string;
  maxRunDurationMs: number;
}): string {
  const start = pricingDay(request.validFrom);
  if (start === undefined || !(request.maxRunDurationMs > 0)) return request.validFrom;
  const verifiedOn =
    request.provider === 'litellm'
      ? request.validFrom
      : capabilityTable.get(request.model)?.pricingProvenance?.verifiedOn;
  const verified = pricingDay(verifiedOn);
  if (verified === undefined) return request.validFrom;
  const needed = start + Math.ceil(request.maxRunDurationMs / DAY_MS);
  const end = Math.min(
    needed,
    verified + STRICT_V2_PRICING_MAX_AGE_DAYS,
    request.provider === 'litellm' ? proxyScheduleEnd(request.model, start) : Infinity,
  );
  return end <= start ? request.validFrom : dayString(end);
}
