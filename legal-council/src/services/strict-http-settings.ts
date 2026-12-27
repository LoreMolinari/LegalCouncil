import type { RunSnapshot } from '../types/run-store.js';
import {
  verifyStrictV2Pricing,
  verifyStrictV2ProxyPricing,
  type StrictV2PricingPolicy,
  type StrictV2ProxyPricingPolicy,
} from '../engine/strict-v2-pricing.js';
import { validateStrictProviderCredentialScope } from './strict-provider-credential-scope.js';

export type FrozenPricing = { inputUsdPerMillion: number; outputUsdPerMillion: number };

function validPricing(
  value: RunSnapshot['pricing'],
): value is RunSnapshot['pricing'] & FrozenPricing {
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.keys(value).sort().join(',') === 'inputUsdPerMillion,outputUsdPerMillion,version' &&
    value.version === 'token-v1' &&
    [value.inputUsdPerMillion, value.outputUsdPerMillion].every(
      (number) =>
        typeof number === 'number' && Number.isFinite(number) && number >= 0 && number <= 1e6,
    )
  );
}

export function directPricing(snapshot: Readonly<RunSnapshot>): StrictV2PricingPolicy | undefined {
  const provider = snapshot.provider;
  const pricing = snapshot.pricing;
  const policy = pricing?.policy;
  if (
    !pricing ||
    Object.keys(pricing).sort().join(',') !==
      'inputUsdPerMillion,outputUsdPerMillion,policy,version' ||
    pricing.version !== 'token-v1' ||
    !verifyStrictV2Pricing(policy) ||
    policy.provider !== provider.provider ||
    policy.model !== provider.model ||
    policy.maxOutputTokens !== provider.maxTokens ||
    policy.inputUsdPerMillion !== pricing.inputUsdPerMillion ||
    policy.outputUsdPerMillion !== pricing.outputUsdPerMillion
  )
    return undefined;
  return policy;
}

export function proxyPricing(
  snapshot: Readonly<RunSnapshot>,
): StrictV2ProxyPricingPolicy | undefined {
  const provider = snapshot.provider;
  const pricing = snapshot.pricing;
  const policy = pricing?.policy;
  if (
    provider.provider !== 'litellm' ||
    !pricing ||
    Object.keys(pricing).sort().join(',') !==
      'inputUsdPerMillion,outputUsdPerMillion,policy,version' ||
    !validPricing({
      version: pricing.version,
      inputUsdPerMillion: pricing.inputUsdPerMillion,
      outputUsdPerMillion: pricing.outputUsdPerMillion,
    }) ||
    !verifyStrictV2ProxyPricing(policy) ||
    policy.model !== provider.model ||
    policy.maxOutputTokens !== provider.maxTokens
  )
    return undefined;
  return policy;
}

export function validateProviderSettings(
  snapshot: Readonly<RunSnapshot>,
  apiKey: string | undefined,
): void {
  const provider = snapshot?.provider;
  if (
    !provider ||
    !['openai', 'anthropic', 'litellm'].includes(provider.provider) ||
    !validateStrictProviderCredentialScope(provider.credentialScope, {
      provider: provider.provider,
      baseUrl: provider.baseUrl,
      apiKey,
    }) ||
    typeof provider.model !== 'string' ||
    !provider.model ||
    provider.model.length > 512 ||
    !Number.isSafeInteger(provider.maxTokens) ||
    provider.maxTokens <= 0 ||
    provider.maxTokens > 1e7 ||
    !['max_tokens', 'max_completion_tokens'].includes(provider.maxTokensField) ||
    (provider.temperature !== null &&
      (!Number.isFinite(provider.temperature) ||
        provider.temperature < 0 ||
        provider.temperature > 2)) ||
    !Number.isSafeInteger(provider.timeoutMs) ||
    provider.timeoutMs <= 0 ||
    provider.timeoutMs > 86400000 ||
    provider.stream !== false ||
    provider.streamUsage !== false ||
    !provider.extraBody ||
    Array.isArray(provider.extraBody) ||
    typeof provider.extraBody !== 'object' ||
    !Object.entries(provider.extraBody).every(
      ([key, value]) =>
        ['top_p', 'top_k', 'frequency_penalty', 'presence_penalty', 'seed'].includes(key) &&
        typeof value === 'number' &&
        Number.isFinite(value),
    )
  )
    throw new Error('Invalid strict HTTP transport settings');
  if (
    provider.provider === 'anthropic' &&
    (provider.temperature !== null || Object.keys(provider.extraBody).length !== 0)
  )
    throw new Error('Unsupported Anthropic strict HTTP transport settings');
}

export function validateSettings(
  snapshot: Readonly<RunSnapshot>,
  apiKey: string | undefined,
): void {
  validateProviderSettings(snapshot, apiKey);
  const provider = snapshot.provider;
  if (provider.provider === 'litellm') {
    if (!validPricing(snapshot.pricing) && !proxyPricing(snapshot))
      throw new Error('Invalid strict HTTP transport pricing');
  } else if (!directPricing(snapshot)) {
    throw new Error('Invalid strict direct-provider pricing policy');
  }
}
