import type { ModelEntry, ModelPriceBand, ModelPricingSchedule } from './providers/types.js';
import { pricingDay } from '../types/pricing-day.js';

export { pricingDay } from '../types/pricing-day.js';

const MAX_TOKENS = 1_000_000_000;
const MILLION = 1_000_000;

export function pricingTokenCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_TOKENS;
}

export function pricingRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MILLION;
}

function knownFields(value: unknown, fields: readonly string[]): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => fields.includes(key))
  );
}

function denseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value) || !value.length) return false;
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) return false;
  }
  return true;
}

export function pricingSourceValid(entry: ModelEntry): boolean {
  const hosts: Record<string, string[]> = {
    openai: ['developers.openai.com', 'platform.openai.com'],
    anthropic: ['platform.claude.com', 'docs.anthropic.com'],
  };
  return (
    knownFields(entry.pricingProvenance, ['sourceUrls', 'verifiedOn']) &&
    denseArray(entry.pricingProvenance.sourceUrls) &&
    entry.pricingProvenance.sourceUrls.every((source) => {
      try {
        if (typeof source !== 'string') return false;
        const url = new URL(source);
        return (
          url.protocol === 'https:' &&
          !url.username &&
          !url.password &&
          (hosts[entry.provider]?.includes(url.hostname) ?? false)
        );
      } catch {
        return false;
      }
    })
  );
}

function scheduleValid(schedule: ModelPricingSchedule): boolean {
  if (
    !knownFields(schedule, ['effectiveOn', 'contextBands', 'cacheStoragePerMTokHour']) ||
    !denseArray(schedule.contextBands)
  )
    return false;
  let previous = 0;
  for (const [index, band] of schedule.contextBands.entries()) {
    if (!band || typeof band !== 'object' || Array.isArray(band)) return false;
    const maximum = band.maxInputTokens;
    if (
      maximum === undefined
        ? index !== schedule.contextBands.length - 1
        : !pricingTokenCount(maximum) ||
          maximum <= previous ||
          index === schedule.contextBands.length - 1
    )
      return false;
    if (maximum !== undefined) previous = maximum;
    if (!bandValid(band)) return false;
  }
  return schedule.cacheStoragePerMTokHour === undefined || schedule.cacheStoragePerMTokHour === 0;
}

function bandValid(band: ModelPriceBand): boolean {
  return (
    knownFields(band, [
      'maxInputTokens',
      'inputPerMTok',
      'outputPerMTok',
      'cacheReadPerMTok',
      'cacheWritePerMTok',
    ]) &&
    pricingRate(band.inputPerMTok) &&
    pricingRate(band.outputPerMTok) &&
    (band.cacheReadPerMTok === undefined || pricingRate(band.cacheReadPerMTok)) &&
    (band.cacheWritePerMTok === undefined ||
      (knownFields(band.cacheWritePerMTok, ['5m', '1h', '30m', '12h']) &&
        Object.entries(band.cacheWritePerMTok).every(
          ([kind, value]) =>
            ['5m', '1h', '30m', '12h'].includes(kind) &&
            typeof value === 'number' &&
            pricingRate(value),
        )))
  );
}

export function selectPricingSchedules(
  entry: ModelEntry,
  start: number,
  end: number,
): ModelPricingSchedule[] | null {
  if (!knownFields(entry.pricing, ['schedules']) || !denseArray(entry.pricing.schedules))
    return null;
  const schedules = entry.pricing.schedules;
  let previous = -Infinity;
  for (const [index, schedule] of schedules.entries()) {
    if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) return null;
    if (!scheduleValid(schedule)) return null;
    if (index === 0) {
      if (schedule.effectiveOn !== undefined) return null;
      continue;
    }
    const effective =
      schedule.effectiveOn === undefined ? undefined : pricingDay(schedule.effectiveOn);
    if (effective === undefined || effective <= previous) return null;
    previous = effective;
  }
  let active = 0;
  for (let index = 1; index < schedules.length; index++) {
    if (pricingDay(schedules[index]!.effectiveOn!)! <= start) active = index;
  }
  return schedules
    .slice(active)
    .filter((schedule, index) => index === 0 || pricingDay(schedule.effectiveOn!)! <= end);
}

export function maxPricingRates(
  schedules: ModelPricingSchedule[],
  maxInput: number,
): [number, number] {
  let input = 0;
  let output = 0;
  for (const schedule of schedules) {
    let lower = 0;
    for (const band of schedule.contextBands) {
      if (lower <= maxInput) {
        input = Math.max(
          input,
          band.inputPerMTok,
          band.cacheReadPerMTok ?? 0,
          ...Object.values(band.cacheWritePerMTok ?? {}),
        );
        output = Math.max(output, band.outputPerMTok);
      }
      lower = (band.maxInputTokens ?? MAX_TOKENS) + 1;
    }
  }
  return [input, output];
}
