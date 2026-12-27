// Core provider, model catalogue, usage, and pricing contracts.
export type ProviderFamily =
  'anthropic' | 'openai' | 'gemini' | 'mistral' | 'ollama' | 'litellm' | 'mock';
export type ModelTier = 1 | 2 | 3;
export type CacheWriteKind = '5m' | '1h' | '30m' | '12h';
type IsoDate = `${number}-${number}-${number}`;

export interface PricingProvenance {
  sourceUrls: readonly [string, ...string[]];
  verifiedOn: IsoDate;
}
export interface ModelPriceBand {
  maxInputTokens?: number;
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: Partial<Record<CacheWriteKind, number>>;
}
export interface ModelPricingSchedule {
  effectiveOn?: IsoDate;
  contextBands: readonly [ModelPriceBand, ...ModelPriceBand[]];
  cacheStoragePerMTokHour?: number;
}
export interface ModelPricing {
  schedules: readonly [ModelPricingSchedule, ...ModelPricingSchedule[]];
}
export interface ModelEntry {
  id: string;
  provider: ProviderFamily;
  tier: ModelTier;
  pricing: ModelPricing;
  tokenEstimate?: { inputTextMultiplier?: number };
  pricingProvenance: PricingProvenance;
  runRequest?: { maxTokens?: number; extraBody?: Record<string, unknown> };
}
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: Partial<Record<CacheWriteKind, number>>;
  cacheStorageTokenHours?: number;
  source: 'provider' | 'estimate';
}
export interface CostBreakdown {
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  cacheStorageCost: number;
  totalCost: number;
  source: 'catalog' | 'catalog-fallback' | 'provider';
}
export interface AgentCallParams {
  role: string;
  tier: number;
  prompt: string;
  schema?: string;
}
export interface AgentCallResult {
  content: string;
  isAiGenerated: boolean;
  tokens?: {
    input?: number;
    output?: number;
    total?: number;
    source?: 'provider' | 'estimate';
  };
  costUsd?: number;
}
export interface AgentProvider {
  callAgent(params: AgentCallParams): Promise<AgentCallResult>;
  getName(): string;
  close(): void;
}
