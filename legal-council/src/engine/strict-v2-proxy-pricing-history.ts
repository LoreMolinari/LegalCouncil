import type { ModelPricing } from './providers/types.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { pricingDay, pricingTokenCount } from './strict-v2-pricing-schedules.js';
import {
  verifyStrictV2ProxyPricing,
  type StrictV2ProxyPricingPolicy,
} from './strict-v2-pricing.js';

type CatalogEntry = { id: string; pricing: ModelPricing };

const single = (inputPerMTok: number, outputPerMTok: number): ModelPricing => ({
  schedules: [{ contextBands: [{ inputPerMTok, outputPerMTok }] }],
});

const revision: readonly CatalogEntry[] = [
  { id: 'mock', pricing: single(0, 0) },
  {
    id: 'claude-opus-5-5',
    pricing: {
      schedules: [
        {
          contextBands: [
            {
              inputPerMTok: 4,
              outputPerMTok: 20,
              cacheReadPerMTok: 0.2,
              cacheWritePerMTok: { '5m': 5, '1h': 8 },
            },
          ],
        },
      ],
    },
  },
  {
    id: 'claude-sonnet-5-5',
    pricing: {
      schedules: [
        {
          contextBands: [
            {
              inputPerMTok: 2,
              outputPerMTok: 10,
              cacheReadPerMTok: 0.1,
              cacheWritePerMTok: { '5m': 2.5, '1h': 4 },
            },
          ],
        },
      ],
    },
  },
  {
    id: 'claude-haiku-4-5-20251001',
    pricing: {
      schedules: [
        {
          contextBands: [
            {
              inputPerMTok: 1,
              outputPerMTok: 5,
              cacheReadPerMTok: 0.1,
              cacheWritePerMTok: { '5m': 1.25, '1h': 2 },
            },
          ],
        },
      ],
    },
  },
  {
    id: 'gpt-6-astra',
    pricing: {
      schedules: [
        {
          contextBands: [
            {
              maxInputTokens: 272_000,
              inputPerMTok: 10,
              outputPerMTok: 50,
              cacheReadPerMTok: 1,
              cacheWritePerMTok: { '30m': 12.5, '12h': 25 },
            },
            {
              inputPerMTok: 20,
              outputPerMTok: 75,
              cacheReadPerMTok: 2,
              cacheWritePerMTok: { '30m': 25, '12h': 50 },
            },
          ],
        },
      ],
    },
  },
  {
    id: 'gpt-6.1-sol',
    pricing: {
      schedules: [
        {
          contextBands: [
            {
              maxInputTokens: 272_000,
              inputPerMTok: 2,
              outputPerMTok: 10,
              cacheReadPerMTok: 0.1,
              cacheWritePerMTok: { '30m': 2.5, '12h': 5 },
            },
            {
              inputPerMTok: 4,
              outputPerMTok: 15,
              cacheReadPerMTok: 0.2,
              cacheWritePerMTok: { '30m': 5, '12h': 10 },
            },
          ],
        },
      ],
    },
  },
  {
    id: 'gpt-6-luna',
    pricing: {
      schedules: [
        {
          contextBands: [
            {
              maxInputTokens: 272_000,
              inputPerMTok: 0.1,
              outputPerMTok: 0.5,
              cacheReadPerMTok: 0.01,
              cacheWritePerMTok: { '30m': 0.125, '12h': 0.25 },
            },
            {
              inputPerMTok: 0.2,
              outputPerMTok: 0.75,
              cacheReadPerMTok: 0.02,
              cacheWritePerMTok: { '30m': 0.25, '12h': 0.5 },
            },
          ],
        },
      ],
    },
  },
  {
    id: 'gemini-3.1-pro-preview',
    pricing: {
      schedules: [
        {
          contextBands: [
            { maxInputTokens: 200_000, inputPerMTok: 2, outputPerMTok: 12, cacheReadPerMTok: 0.2 },
            { inputPerMTok: 4, outputPerMTok: 18, cacheReadPerMTok: 0.4 },
          ],
          cacheStoragePerMTokHour: 4.5,
        },
      ],
    },
  },
  {
    id: 'gemini-3.8-flash',
    pricing: {
      schedules: [
        {
          contextBands: [{ inputPerMTok: 0.75, outputPerMTok: 3.75, cacheReadPerMTok: 0.075 }],
          cacheStoragePerMTokHour: 0.5,
        },
        {
          effectiveOn: '2027-01-01',
          contextBands: [{ inputPerMTok: 1.5, outputPerMTok: 7.5, cacheReadPerMTok: 0.15 }],
          cacheStoragePerMTokHour: 1,
        },
      ],
    },
  },
  { id: 'mistral-large-3-25-12', pricing: single(0.5, 1.5) },
  { id: 'mistral-small-4-0-26-03', pricing: single(0.15, 0.6) },
  { id: 'ollama/qwen3:8b', pricing: single(0, 0) },
  { id: 'ollama/qwen3:32b', pricing: single(0, 0) },
  { id: 'ollama/gemma4:26b', pricing: single(0, 0) },
];

const revisionSha256 = '774abc2d90cd989288b3fc70e5fbf2844b7348c878f6ada587765646661d2c76';

export function historicalStrictV2ProxyRates(
  policy: StrictV2ProxyPricingPolicy,
): { inputUsdPerMillion: number; outputUsdPerMillion: number } | undefined {
  try {
    if (!verifyStrictV2ProxyPricing(policy) || strictV2Encode(revision).sha256 !== revisionSha256)
      return undefined;
    if (pricingDay(policy.validFrom) === undefined || !pricingTokenCount(policy.maxInputTokens))
      return undefined;
    const model =
      revision.find((entry) => entry.id === policy.model) ??
      (policy.model.includes('/')
        ? revision.find(
            (entry) => entry.id === policy.model.slice(policy.model.lastIndexOf('/') + 1),
          )
        : undefined);
    const schedule =
      model?.pricing.schedules
        .filter((item) => !item.effectiveOn || item.effectiveOn <= policy.validFrom)
        .sort((first, second) =>
          (second.effectiveOn ?? '').localeCompare(first.effectiveOn ?? ''),
        )[0] ?? model?.pricing.schedules[0];
    const band =
      schedule?.contextBands.find(
        (item) => item.maxInputTokens === undefined || policy.maxInputTokens <= item.maxInputTokens,
      ) ?? schedule?.contextBands[schedule.contextBands.length - 1];
    const allBands = revision.flatMap((entry) =>
      entry.pricing.schedules.flatMap((item) => item.contextBands),
    );
    const inputRate = band?.inputPerMTok ?? Math.max(...allBands.map((item) => item.inputPerMTok));
    const outputRate =
      band?.outputPerMTok ?? Math.max(...allBands.map((item) => item.outputPerMTok));
    const inputCost = (policy.maxInputTokens * inputRate) / 1_000_000;
    return {
      inputUsdPerMillion: (inputCost * 1_000_000) / policy.maxInputTokens,
      outputUsdPerMillion: (1_000_000 * outputRate) / 1_000_000,
    };
  } catch {
    return undefined;
  }
}

export function verifyHistoricalStrictV2ProxyRates(
  policy: StrictV2ProxyPricingPolicy,
  pricing: { inputUsdPerMillion: number; outputUsdPerMillion: number },
): boolean {
  try {
    const expected = historicalStrictV2ProxyRates(policy);
    if (!expected || !pricing || typeof pricing !== 'object' || Array.isArray(pricing))
      return false;
    const input = Object.getOwnPropertyDescriptor(pricing, 'inputUsdPerMillion');
    const output = Object.getOwnPropertyDescriptor(pricing, 'outputUsdPerMillion');
    return (
      !!input &&
      !!output &&
      input.enumerable === true &&
      output.enumerable === true &&
      'value' in input &&
      'value' in output &&
      input.value === expected.inputUsdPerMillion &&
      output.value === expected.outputUsdPerMillion
    );
  } catch {
    return false;
  }
}
