export interface GenerationPricingIdentity {
  readonly rootId: string;
  readonly generation: number;
}

interface GenerationCatalogPricingPolicy {
  readonly version: 'catalog-bound-v1';
  readonly provider: 'openai' | 'anthropic';
  readonly model: string;
  readonly verifiedOn: string;
  readonly sourceUrls: readonly string[];
  readonly validFrom: string;
  readonly validThrough: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly inputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
  readonly cacheMode: 'included-in-input-no-storage';
}

interface GenerationProxyPricingPolicy {
  readonly version: 'proxy-estimate-v1';
  readonly provider: 'litellm';
  readonly model: string;
  readonly validFrom: string;
  readonly validThrough: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly cacheMode: 'included-in-input-no-storage';
}

export type GenerationPricingEvidence =
  | {
      readonly version: 'generation-pricing-v1';
      readonly rootId: string;
      readonly generation: number;
      readonly kind: 'catalog-bound';
      readonly policy: GenerationCatalogPricingPolicy;
    }
  | {
      readonly version: 'generation-pricing-v1';
      readonly rootId: string;
      readonly generation: number;
      readonly kind: 'proxy-estimate';
      readonly policy: GenerationProxyPricingPolicy;
      readonly rates: {
        readonly inputUsdPerMillion: number;
        readonly outputUsdPerMillion: number;
      };
    };
