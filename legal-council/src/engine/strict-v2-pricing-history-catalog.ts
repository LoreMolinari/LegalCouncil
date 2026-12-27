import type { ModelEntry, ModelPricing } from './providers/types.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';

const sources = {
  openai: [
    'https://developers.openai.com/api/docs/pricing?context-length=long',
    'https://developers.openai.com/api/docs/models',
  ],
  anthropic: [
    'https://platform.claude.com/docs/en/about-claude/pricing',
    'https://platform.claude.com/docs/en/about-claude/models/overview',
    'https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions',
  ],
} as const;

function openai(values: readonly number[]): ModelPricing {
  const [input, output, read, write30, write12, longInput, longOutput, longRead, long30, long12] =
    values as readonly [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
  return {
    schedules: [
      {
        contextBands: [
          {
            maxInputTokens: 272_000,
            inputPerMTok: input,
            outputPerMTok: output,
            cacheReadPerMTok: read,
            cacheWritePerMTok: { '30m': write30, '12h': write12 },
          },
          {
            inputPerMTok: longInput,
            outputPerMTok: longOutput,
            cacheReadPerMTok: longRead,
            cacheWritePerMTok: { '30m': long30, '12h': long12 },
          },
        ],
      },
    ],
  };
}

function anthropic(
  input: number,
  output: number,
  read: number,
  write5: number,
  write1: number,
): ModelPricing {
  return {
    schedules: [
      {
        contextBands: [
          {
            inputPerMTok: input,
            outputPerMTok: output,
            cacheReadPerMTok: read,
            cacheWritePerMTok: { '5m': write5, '1h': write1 },
          },
        ],
      },
    ],
  };
}

function entry(id: string, provider: 'openai' | 'anthropic', pricing: ModelPricing): ModelEntry {
  return {
    id,
    provider,
    tier: 1,
    pricing,
    pricingProvenance: {
      verifiedOn: '2026-10-25',
      sourceUrls: sources[provider],
    },
  };
}

const revision = [
  entry('claude-opus-5-5', 'anthropic', anthropic(4, 20, 0.2, 5, 8)),
  entry('claude-sonnet-5-5', 'anthropic', anthropic(2, 10, 0.1, 2.5, 4)),
  entry('claude-haiku-4-5-20251001', 'anthropic', anthropic(1, 5, 0.1, 1.25, 2)),
  entry('gpt-6-astra', 'openai', openai([10, 50, 1, 12.5, 25, 20, 75, 2, 25, 50])),
  entry('gpt-6.1-sol', 'openai', openai([2, 10, 0.1, 2.5, 5, 4, 15, 0.2, 5, 10])),
  entry('gpt-6-luna', 'openai', openai([0.1, 0.5, 0.01, 0.125, 0.25, 0.2, 0.75, 0.02, 0.25, 0.5])),
];

const revisionSha256 = 'fd8d4656dece9a6fdb14242a35b667645cb8e22c57d6bc657bb8a99c7fd971dd';

export function retainedStrictV2CatalogEntries(model: string): readonly ModelEntry[] {
  if (strictV2Encode(revision).sha256 !== revisionSha256) return [];
  return revision.filter((entry) => entry.id === model);
}
