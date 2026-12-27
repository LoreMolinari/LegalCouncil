import { createHash } from 'node:crypto';
import type { AgentCallParams } from '../engine/providers/types.js';
import type { ProviderSnapshot } from '../types/run-store.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { buildAgentSystemPrompt } from '../engine/turn-resolution.js';
import { StrictRequestUnpriced } from '../engine/strict-worker-contract.js';
import {
  boundStrictV2Pricing,
  estimateStrictV2ProxyPricing,
  type StrictV2BoundedPricingPolicy,
  type StrictV2PricingPolicy,
  type StrictV2ProxyPricingPolicy,
} from '../engine/strict-v2-pricing.js';

const MAX_REQUEST_BYTES = 16 * 1024 * 1024;

interface StrictV2PreparedRequestBase {
  readonly version: 'strict-request-bound-v1';
  readonly url: string;
  readonly body: string;
  readonly bodySha256: string;
  readonly requestBytes: number;
  readonly messageUtf8Bytes: number;
  readonly date: string;
  readonly tokensPerByte: number;
  readonly framingTokens: number;
  readonly inputTokenUpperBound: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly costComplete: false;
}

export interface StrictV2PreparedRequest extends StrictV2PreparedRequestBase {
  readonly costUpperBoundUsd: number;
}

export interface StrictV2PreparedProxyRequest extends StrictV2PreparedRequestBase {
  readonly costUpperBoundUsd: null;
  readonly proxyCostEstimateUsd: number;
}

function validateRequest(
  provider: Readonly<ProviderSnapshot>,
  policy: StrictV2BoundedPricingPolicy,
  params: Readonly<AgentCallParams>,
  inputBound: Readonly<{ tokensPerByte: number; framingTokens: number }>,
): void {
  if (
    !provider ||
    !policy ||
    !params ||
    (provider.provider !== 'openai' &&
      provider.provider !== 'anthropic' &&
      provider.provider !== 'litellm') ||
    provider.provider !== policy.provider ||
    provider.model !== policy.model ||
    provider.maxTokens !== policy.maxOutputTokens ||
    (provider.provider === 'openai' && provider.maxTokensField !== 'max_completion_tokens') ||
    (provider.provider === 'anthropic' && provider.maxTokensField !== 'max_tokens') ||
    (provider.provider === 'litellm' &&
      provider.maxTokensField !== 'max_tokens' &&
      provider.maxTokensField !== 'max_completion_tokens') ||
    provider.stream !== false ||
    provider.streamUsage !== false ||
    typeof params.role !== 'string' ||
    typeof params.prompt !== 'string' ||
    (params.schema !== undefined && typeof params.schema !== 'string') ||
    typeof provider.baseUrl !== 'string' ||
    !provider.baseUrl ||
    !provider.extraBody ||
    typeof provider.extraBody !== 'object' ||
    Array.isArray(provider.extraBody) ||
    !inputBound ||
    !Number.isSafeInteger(inputBound.tokensPerByte) ||
    inputBound.tokensPerByte < 1 ||
    !Number.isSafeInteger(inputBound.framingTokens) ||
    inputBound.framingTokens < 0
  )
    throw new Error('Invalid strict bounded request');
}

function validateRequestSettings(provider: Readonly<ProviderSnapshot>): Record<string, unknown> {
  const extra = JSON.parse(strictV2Encode(provider.extraBody).json) as Record<string, unknown>;
  if (
    !Object.entries(extra).every(
      ([key, value]) =>
        ['top_p', 'top_k', 'frequency_penalty', 'presence_penalty', 'seed'].includes(key) &&
        typeof value === 'number' &&
        Number.isFinite(value),
    ) ||
    (provider.provider === 'anthropic' &&
      (provider.temperature !== null || Object.keys(extra).length !== 0)) ||
    (provider.temperature !== null &&
      (!Number.isFinite(provider.temperature) ||
        provider.temperature < 0 ||
        provider.temperature > 2))
  )
    throw new Error('Invalid strict bounded request settings');
  return extra;
}

/**
 * Captures the exact request and a conditional upper bound before any dispatch.
 * The caller must independently prove the supplied tokens-per-byte and framing
 * assumptions cover every billed input token, including provider-added content
 * and cache charges. For a proxy, the cost is only an MVP estimate, not an
 * upper bound: routing, retries and unknown charges remain outside local control.
 * Neither this artifact nor its digest is dispatch authority or proof of billing.
 */
export function prepareStrictV2BoundedRequest(
  provider: Readonly<ProviderSnapshot>,
  policy: StrictV2PricingPolicy,
  params: Readonly<AgentCallParams>,
  date: string,
  inputBound: Readonly<{ tokensPerByte: number; framingTokens: number }>,
): Readonly<StrictV2PreparedRequest>;
export function prepareStrictV2BoundedRequest(
  provider: Readonly<ProviderSnapshot>,
  policy: StrictV2ProxyPricingPolicy,
  params: Readonly<AgentCallParams>,
  date: string,
  inputBound: Readonly<{ tokensPerByte: number; framingTokens: number }>,
): Readonly<StrictV2PreparedProxyRequest>;
export function prepareStrictV2BoundedRequest(
  provider: Readonly<ProviderSnapshot>,
  policy: StrictV2BoundedPricingPolicy,
  params: Readonly<AgentCallParams>,
  date: string,
  inputBound: Readonly<{ tokensPerByte: number; framingTokens: number }>,
): Readonly<StrictV2PreparedRequest | StrictV2PreparedProxyRequest> {
  validateRequest(provider, policy, params, inputBound);
  const extra = validateRequestSettings(provider);
  const system = buildAgentSystemPrompt(params.role, params.schema ?? '');
  const messageUtf8Bytes =
    Buffer.byteLength(system, 'utf8') + Buffer.byteLength(params.prompt, 'utf8');
  const inputTokenUpperBound =
    messageUtf8Bytes * inputBound.tokensPerByte + inputBound.framingTokens;
  if (!Number.isSafeInteger(inputTokenUpperBound) || inputTokenUpperBound > policy.maxInputTokens)
    throw new StrictRequestUnpriced('Strict bounded request input exceeds pricing limit');
  if (date < policy.validFrom || date > policy.validThrough)
    throw new StrictRequestUnpriced('Strict bounded request is outside the pricing window');
  // Reserve for this prompt's own input bound, not the policy's input limit.
  const bound =
    policy.provider === 'litellm'
      ? estimateStrictV2ProxyPricing(policy, date, inputTokenUpperBound)
      : boundStrictV2Pricing(policy, date, inputTokenUpperBound);
  if (!bound.ok) throw new Error('Strict bounded request pricing unavailable');
  const body = JSON.stringify({
    model: provider.model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: params.prompt },
    ],
    ...(provider.temperature === null ? {} : { temperature: provider.temperature }),
    [provider.maxTokensField]: provider.maxTokens,
    ...extra,
  });
  const requestBytes = Buffer.byteLength(body, 'utf8');
  if (requestBytes > MAX_REQUEST_BYTES)
    throw new Error('Strict provider request exceeded size limit');
  const bodySha256 = createHash('sha256').update(body, 'utf8').digest('hex');
  const prepared = {
    version: 'strict-request-bound-v1' as const,
    url: `${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`,
    body,
    bodySha256,
    requestBytes,
    messageUtf8Bytes,
    date,
    tokensPerByte: inputBound.tokensPerByte,
    framingTokens: inputBound.framingTokens,
    inputTokenUpperBound,
    maxInputTokens: policy.maxInputTokens,
    maxOutputTokens: policy.maxOutputTokens,
    costComplete: false as const,
  };
  return Object.freeze(
    policy.provider === 'litellm'
      ? { ...prepared, costUpperBoundUsd: null, proxyCostEstimateUsd: bound.value.costUsd }
      : { ...prepared, costUpperBoundUsd: bound.value.costUsd },
  );
}
