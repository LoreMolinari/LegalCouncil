import type { ModelEntry, ModelPricing } from './types.js';

const verifiedOn = '2026-10-25';
const sourceUrls: Record<string, readonly [string, ...string[]]> = {
  anthropic: [
    'https://platform.claude.com/docs/en/about-claude/pricing',
    'https://platform.claude.com/docs/en/about-claude/models/overview',
    'https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions',
  ],
  openai: [
    'https://developers.openai.com/api/docs/pricing?context-length=long',
    'https://developers.openai.com/api/docs/models',
  ],
  gemini: [
    'https://ai.google.dev/gemini-api/docs/pricing',
    'https://ai.google.dev/gemini-api/docs/models',
  ],
  mistralLarge: [
    'https://docs.mistral.ai/inference/pricing',
    'https://docs.mistral.ai/models/mistral-large-3-25-12',
  ],
  mistralSmall: [
    'https://docs.mistral.ai/inference/pricing',
    'https://docs.mistral.ai/models/mistral-small-4-0-26-03',
  ],
  ollamaQwen8: ['https://ollama.com/library/qwen3', 'https://docs.ollama.com/faq'],
  ollamaQwen32: ['https://ollama.com/library/qwen3', 'https://docs.ollama.com/faq'],
  ollamaGemma: ['https://ollama.com/library/gemma4', 'https://docs.ollama.com/faq'],
  // The offline mock has no vendor price page; the example domain stands in for one.
  mock: ['https://example.com/legal-council/mock-provider'],
};
const single = (
  input: number,
  output: number,
  cacheRead?: number,
  writes?: ModelPricing['schedules'][number]['contextBands'][number]['cacheWritePerMTok'],
  storage?: number,
): ModelPricing => ({
  schedules: [
    {
      contextBands: [
        {
          inputPerMTok: input,
          outputPerMTok: output,
          ...(cacheRead === undefined ? {} : { cacheReadPerMTok: cacheRead }),
          ...(writes ? { cacheWritePerMTok: writes } : {}),
        },
      ],
      ...(storage === undefined ? {} : { cacheStoragePerMTokHour: storage }),
    },
  ],
});
const openai = (
  si: number,
  so: number,
  sc: number,
  sw30: number,
  sw12: number,
  li: number,
  lo: number,
  lc: number,
  lw30: number,
  lw12: number,
): ModelPricing => ({
  schedules: [
    {
      contextBands: [
        {
          maxInputTokens: 272_000,
          inputPerMTok: si,
          outputPerMTok: so,
          cacheReadPerMTok: sc,
          cacheWritePerMTok: { '30m': sw30, '12h': sw12 },
        },
        {
          inputPerMTok: li,
          outputPerMTok: lo,
          cacheReadPerMTok: lc,
          cacheWritePerMTok: { '30m': lw30, '12h': lw12 },
        },
      ],
    },
  ],
});
const entry = (
  id: string,
  provider: ModelEntry['provider'],
  tier: ModelEntry['tier'],
  pricing: ModelPricing,
  source: keyof typeof sourceUrls,
  extra: Pick<ModelEntry, 'runRequest' | 'tokenEstimate'> = {},
): ModelEntry => ({
  id,
  provider,
  tier,
  pricing,
  pricingProvenance: { sourceUrls: sourceUrls[source]!, verifiedOn },
  ...extra,
});
const models: ModelEntry[] = [
  entry('mock', 'mock', 3, single(0, 0), 'mock'),
  entry('claude-opus-5-5', 'anthropic', 1, single(4, 20, 0.2, { '5m': 5, '1h': 8 }), 'anthropic', {
    tokenEstimate: { inputTextMultiplier: 1.3 },
  }),
  entry(
    'claude-sonnet-5-5',
    'anthropic',
    1,
    single(2, 10, 0.1, { '5m': 2.5, '1h': 4 }),
    'anthropic',
    { tokenEstimate: { inputTextMultiplier: 1.3 } },
  ),
  entry(
    'claude-haiku-4-5-20251001',
    'anthropic',
    2,
    single(1, 5, 0.1, { '5m': 1.25, '1h': 2 }),
    'anthropic',
  ),
  entry('gpt-6-astra', 'openai', 1, openai(10, 50, 1, 12.5, 25, 20, 75, 2, 25, 50), 'openai'),
  entry('gpt-6.1-sol', 'openai', 1, openai(2, 10, 0.1, 2.5, 5, 4, 15, 0.2, 5, 10), 'openai'),
  entry(
    'gpt-6-luna',
    'openai',
    3,
    openai(0.1, 0.5, 0.01, 0.125, 0.25, 0.2, 0.75, 0.02, 0.25, 0.5),
    'openai',
  ),
  entry(
    'gemini-3.1-pro-preview',
    'gemini',
    1,
    {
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
    'gemini',
  ),
  entry(
    'gemini-3.8-flash',
    'gemini',
    2,
    {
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
    'gemini',
  ),
  entry('mistral-large-3-25-12', 'mistral', 1, single(0.5, 1.5), 'mistralLarge'),
  entry('mistral-small-4-0-26-03', 'mistral', 2, single(0.15, 0.6), 'mistralSmall'),
  entry('ollama/qwen3:8b', 'ollama', 2, single(0, 0), 'ollamaQwen8'),
  entry('ollama/qwen3:32b', 'ollama', 1, single(0, 0), 'ollamaQwen32'),
  entry('ollama/gemma4:26b', 'ollama', 2, single(0, 0), 'ollamaGemma'),
];
const modelMap = new Map(models.map((model) => [model.id, model]));
if (modelMap.size !== models.length) throw new Error('Duplicate model id in model catalogue');
export const capabilityTable = modelMap;
export function findModelEntry(modelId: string): ModelEntry | undefined {
  return (
    modelMap.get(modelId) ??
    (modelId.includes('/') ? modelMap.get(modelId.slice(modelId.lastIndexOf('/') + 1)) : undefined)
  );
}
