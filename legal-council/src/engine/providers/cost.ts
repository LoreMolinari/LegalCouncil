import type {
  CacheWriteKind,
  CostBreakdown,
  ModelPriceBand,
  ModelPricingSchedule,
  TokenUsage,
} from './types.js';
import { capabilityTable, findModelEntry } from './models.js';

const writeKinds: CacheWriteKind[] = ['5m', '1h', '30m', '12h'];
const validCount = (value: number, name: string): void => {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${name} must be a non-negative safe integer`);
};
export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
export function createEstimatedUsage(
  inputTextTokens: number,
  otherInputTokens: number,
  outputTokens: number,
  inputTextMultiplier = 1,
): TokenUsage {
  for (const [n, label] of [
    [inputTextTokens, 'inputTextTokens'],
    [otherInputTokens, 'otherInputTokens'],
    [outputTokens, 'outputTokens'],
  ] as const)
    validCount(n, label);
  if (!Number.isFinite(inputTextMultiplier) || inputTextMultiplier < 1)
    throw new RangeError('inputTextMultiplier must be finite and at least 1');
  const adjustedInput = Math.ceil(inputTextTokens * inputTextMultiplier) + otherInputTokens;
  validCount(adjustedInput, 'adjusted inputTokens');
  return { inputTokens: adjustedInput, outputTokens, source: 'estimate' };
}
function dated(pricing: { schedules: readonly ModelPricingSchedule[] }, date: string) {
  const eligible = pricing.schedules.filter(
    (schedule) => !schedule.effectiveOn || schedule.effectiveOn <= date,
  );
  return (
    eligible.sort((a, b) => (b.effectiveOn ?? '').localeCompare(a.effectiveOn ?? ''))[0] ??
    pricing.schedules[0]!
  );
}
function selectBand(schedule: ModelPricingSchedule, input: number): ModelPriceBand {
  return (
    schedule.contextBands.find(
      (band) => band.maxInputTokens === undefined || input <= band.maxInputTokens,
    ) ?? schedule.contextBands[schedule.contextBands.length - 1]!
  );
}
function maximumRate(key: 'inputPerMTok' | 'outputPerMTok' | 'cacheReadPerMTok'): number {
  const rates = [...capabilityTable.values()].flatMap((entry) =>
    entry.pricing.schedules.flatMap((schedule) =>
      schedule.contextBands.map((band) => band[key] ?? 0),
    ),
  );
  if (key === 'cacheReadPerMTok' && rates.every((rate) => rate === 0))
    return maximumRate('inputPerMTok');
  return Math.max(...rates);
}
function validateUsage(usage: TokenUsage): { cached: number; writes: number } {
  validCount(usage.inputTokens, 'inputTokens');
  validCount(usage.outputTokens, 'outputTokens');
  const cached = usage.cachedInputTokens ?? 0;
  validCount(cached, 'cachedInputTokens');
  let writes = 0;
  for (const kind of writeKinds) {
    const count = usage.cacheWriteTokens?.[kind] ?? 0;
    validCount(count, `cacheWriteTokens.${kind}`);
    writes += count;
  }
  const storageHours = usage.cacheStorageTokenHours ?? 0;
  if (!Number.isFinite(storageHours) || storageHours < 0)
    throw new RangeError('cacheStorageTokenHours must be a non-negative finite number');
  if (cached + writes > usage.inputTokens)
    throw new RangeError('Cached reads and cache writes must be disjoint subsets of input tokens');
  return { cached, writes };
}
function writeCost(
  usage: TokenUsage,
  band: ModelPriceBand | undefined,
  inputRate: number,
  fallback: boolean,
) {
  return writeKinds.reduce((cost, kind) => {
    const count = usage.cacheWriteTokens?.[kind] ?? 0;
    const rate = fallback
      ? Math.max(
          inputRate,
          ...[...capabilityTable.values()].flatMap((entry) =>
            entry.pricing.schedules.flatMap((schedule) =>
              schedule.contextBands.map(
                (item) => item.cacheWritePerMTok?.[kind] ?? item.inputPerMTok,
              ),
            ),
          ),
        )
      : (band?.cacheWritePerMTok?.[kind] ?? inputRate);
    return cost + (count * rate) / 1e6;
  }, 0);
}
export function calculateCallCost(params: {
  modelId: string;
  usage: TokenUsage;
  pricingDate: string;
}): CostBreakdown {
  const { usage } = params;
  const { cached, writes } = validateUsage(usage);
  const model = findModelEntry(params.modelId);
  if (!model && capabilityTable.size === 0)
    throw new Error('Cannot price unknown model: pricing catalogue is empty');
  const schedule = model ? dated(model.pricing, params.pricingDate) : undefined;
  const band = schedule ? selectBand(schedule, usage.inputTokens) : undefined;
  const inputRate = band?.inputPerMTok ?? maximumRate('inputPerMTok');
  const outputRate = band?.outputPerMTok ?? maximumRate('outputPerMTok');
  const cacheRate = band
    ? (band.cacheReadPerMTok ?? inputRate)
    : Math.max(inputRate, maximumRate('cacheReadPerMTok'));
  const inputCost = ((usage.inputTokens - cached - writes) * inputRate) / 1e6;
  const outputCost = (usage.outputTokens * outputRate) / 1e6;
  const cacheReadCost = (cached * cacheRate) / 1e6;
  const cacheWriteCost = writeCost(usage, band, inputRate, !model);
  const storageRate =
    schedule?.cacheStoragePerMTokHour ?? (model ? 0 : maximumRate('inputPerMTok'));
  const cacheStorageCost = ((usage.cacheStorageTokenHours ?? 0) * storageRate) / 1e6;
  return {
    inputCost,
    outputCost,
    cacheReadCost,
    cacheWriteCost,
    cacheStorageCost,
    totalCost: inputCost + outputCost + cacheReadCost + cacheWriteCost + cacheStorageCost,
    source: model ? 'catalog' : 'catalog-fallback',
  };
}
