import type Database from 'better-sqlite3';
import { calculateCallCost } from '../engine/providers/cost.js';
import { findModelEntry } from '../engine/providers/models.js';
import {
  freezeStrictV2Pricing,
  freezeStrictV2ProxyPricing,
  verifyHistoricalStrictV2Pricing,
  verifyStrictV2Pricing,
  verifyStrictV2ProxyPricing,
  type StrictV2BoundedPricingPolicy,
} from '../engine/strict-v2-pricing.js';
import { verifyHistoricalStrictV2ProxyRates } from '../engine/strict-v2-proxy-pricing-history.js';
import { STRICT_PROVIDER_TIMEOUT_MS } from '../engine/strict-v2-pricing-window.js';
import { assertStrictV2Transaction } from '../db/strict-v2-connection.js';
import type { ChildCheckpoint, ProviderSnapshot } from '../types/run-store.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import type { StrictV2Snapshot } from '../types/strict-v2-history.js';
import { environmentKey } from './credentials.js';
import { ServiceError } from './errors.js';
import { LaunchRegistry } from './launch-registry.js';
import { assertLaunchWithinGlobalBudget, validateLaunch } from './run-launch.js';
import { assertPricedProxyModel, runOutputTokens } from './run-providers.js';
import { readConfig } from './settings.js';
import { isStrictBearerKey } from '../engine/strict-http-request.js';
import {
  deriveStrictProviderCredentialScope,
  validateStrictProviderCredentialScope,
} from './strict-provider-credential-scope.js';
import { bootstrapValidatedStrictV2Launch } from './strict-v2-bootstrap.js';
import { prepareStrictV2InitialLaunch } from './strict-v2-launch-preparation.js';
import { findProcedureForProfile } from './run-setup.js';

const ENDPOINTS = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
} as const;

type PricingWindow = {
  validThrough: string;
  maxInputTokens: number;
};

type PreparedConfiguredLaunch = {
  snapshot: StrictV2Snapshot;
  checkpoints: ChildCheckpoint[];
  pricingPolicy: StrictV2BoundedPricingPolicy;
  expectedStoredCapUsd: number;
};

function freezeDeep(value: unknown): void {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
}

/**
 * Experimental preparation, not launch authorization. The pricing policy is retained alongside
 * the bootstrap-compatible rates; neither proves provider billing or authorizes dispatch.
 */
export async function prepareStrictV2ConfiguredLaunch(
  db: Database.Database,
  runId: string,
  registry: LaunchRegistry,
  window: PricingWindow,
  capUsd?: number,
  log: (message: string) => void = () => {},
): Promise<PreparedConfiguredLaunch> {
  const before = readConfig(db);
  const providerName = before.default_provider.value;
  const model = before.default_model.value.trim();
  const proxyBaseUrl = before.litellm_base_url.value.trim();
  if (providerName !== 'openai' && providerName !== 'anthropic' && providerName !== 'litellm')
    throw new ServiceError(
      'precondition',
      'Strict configured preparation requires a configured HTTP provider',
    );
  assertPricedProxyModel(providerName, model);

  const launch = await validateLaunch(db, runId, { registry, capUsd }, log);
  try {
    const after = readConfig(db);
    if (
      after.default_provider.value !== providerName ||
      after.default_model.value.trim() !== model ||
      (providerName === 'litellm' && after.litellm_base_url.value.trim() !== proxyBaseUrl) ||
      launch.provider.getName() !== `${providerName}/${model}`
    )
      throw new ServiceError('precondition', 'Provider configuration changed during preparation');

    const { provider, pricingPolicy } = configuredProvider(
      providerName,
      model,
      launch.startedAt,
      window,
      proxyBaseUrl,
    );
    const pricing = configuredPricing(pricingPolicy, model, launch.startedAt, window);
    const prepared = prepareStrictV2InitialLaunch(db, launch, provider, pricing);
    const detached = JSON.parse(
      strictV2Encode({
        snapshot: prepared.snapshot,
        checkpoints: prepared.checkpoints,
        pricingPolicy,
        expectedStoredCapUsd: prepared.expectedStoredCapUsd,
      }).json,
    ) as PreparedConfiguredLaunch;
    freezeDeep(detached);
    return detached;
  } finally {
    launch.provider.close();
  }
}

function configuredPricing(
  pricingPolicy: StrictV2BoundedPricingPolicy,
  model: string,
  startedAt: string,
  window: PricingWindow,
) {
  const rates =
    pricingPolicy.version === 'catalog-bound-v1'
      ? pricingPolicy
      : proxyRates(model, startedAt.slice(0, 10), window.maxInputTokens);
  if (
    pricingPolicy.version === 'catalog-bound-v1' &&
    !verifyHistoricalStrictV2Pricing(pricingPolicy)
  )
    throw new ServiceError(
      'precondition',
      'Strict direct pricing has no retained catalog evidence',
    );
  assertRetainedProxyRates(pricingPolicy, rates);
  return {
    version: 'token-v1' as const,
    inputUsdPerMillion: rates.inputUsdPerMillion,
    outputUsdPerMillion: rates.outputUsdPerMillion,
    policy:
      pricingPolicy.version === 'catalog-bound-v1'
        ? { ...pricingPolicy, sourceUrls: [...pricingPolicy.sourceUrls] }
        : { ...pricingPolicy },
  };
}

function replayablePricing(value: unknown): value is StrictV2BoundedPricingPolicy {
  return (
    verifyStrictV2ProxyPricing(value) ||
    (verifyStrictV2Pricing(value) && verifyHistoricalStrictV2Pricing(value))
  );
}

function configuredProvider(
  providerName: 'openai' | 'anthropic' | 'litellm',
  model: string,
  startedAt: string,
  window: PricingWindow,
  proxyBaseUrl: string,
): { provider: ProviderSnapshot; pricingPolicy: PreparedConfiguredLaunch['pricingPolicy'] } {
  const baseUrl = providerName === 'litellm' ? proxyBaseUrl : ENDPOINTS[providerName];
  const apiKey = environmentKey(providerName);
  // The worker refuses such a key only after its first call is recorded as sent, which would keep
  // the budget reserved. AI drafting accepts it, so the message is about runs.
  if (apiKey !== undefined && !isStrictBearerKey(apiKey))
    throw new ServiceError(
      'precondition',
      `The ${providerName} credential cannot be used for a run: a run accepts only letters, digits and - . _ ~ + / in a key, with = only at the end.`,
    );
  let credentialScope: string;
  try {
    credentialScope = deriveStrictProviderCredentialScope({
      provider: providerName,
      baseUrl,
      apiKey,
    });
  } catch {
    throw new ServiceError('precondition', 'Strict provider credential is unavailable or invalid');
  }
  const maxTokens = runOutputTokens(model);
  const request = {
    provider: providerName,
    model,
    validFrom: startedAt.slice(0, 10),
    validThrough: window.validThrough,
    maxInputTokens: window.maxInputTokens,
    maxOutputTokens: maxTokens,
    cacheMode: 'included-in-input-no-storage' as const,
  };
  const result =
    providerName === 'litellm'
      ? freezeStrictV2ProxyPricing(request)
      : freezeStrictV2Pricing(request);
  if (!result.ok)
    throw new ServiceError('precondition', `Strict pricing unavailable: ${result.reason}`);
  return {
    provider: {
      provider: providerName,
      baseUrl,
      model,
      maxTokens,
      maxTokensField: providerName === 'openai' ? 'max_completion_tokens' : 'max_tokens',
      temperature: null,
      stream: false,
      streamUsage: false,
      timeoutMs: STRICT_PROVIDER_TIMEOUT_MS,
      extraBody: (findModelEntry(model)?.runRequest?.extraBody ??
        {}) as ProviderSnapshot['extraBody'],
      credentialScope,
    },
    pricingPolicy: result.value,
  };
}

function proxyRates(model: string, date: string, maxInputTokens: number) {
  const input = calculateCallCost({
    modelId: model,
    pricingDate: date,
    usage: { inputTokens: maxInputTokens, outputTokens: 0, source: 'estimate' },
  }).inputCost;
  const output = calculateCallCost({
    modelId: model,
    pricingDate: date,
    usage: { inputTokens: maxInputTokens, outputTokens: 1_000_000, source: 'estimate' },
  }).outputCost;
  const inputUsdPerMillion = (input * 1_000_000) / maxInputTokens;
  if (
    ![inputUsdPerMillion, output].every((rate) => Number.isFinite(rate) && rate >= 0 && rate <= 1e6)
  )
    throw new ServiceError('precondition', 'Strict proxy estimate is unavailable');
  return { inputUsdPerMillion, outputUsdPerMillion: output };
}

/**
 * Diagnostic reservation only. SQLite serializes settings writes, but cannot lock the
 * process environment, keychain, catalog files, or procedure files across processes.
 */
export function bootstrapStrictV2ConfiguredLaunch(
  db: Database.Database,
  prepared: PreparedConfiguredLaunch,
  owner: { pid: number; processIdentity: string; handshakeId: string },
  assertOwnership: () => void = () => {},
): void {
  const detached = JSON.parse(strictV2Encode(prepared).json) as PreparedConfiguredLaunch;
  const input = {
    snapshot: detached.snapshot,
    checkpoints: detached.checkpoints,
    expectedStoredCapUsd: detached.expectedStoredCapUsd,
    owner,
  };
  bootstrapValidatedStrictV2Launch(db, input, (connection) => {
    assertStrictV2Transaction(connection);
    assertOwnership();
    validateConfiguredReservation(connection, detached);
    assertOwnership();
    return assertLaunchWithinGlobalBudget(connection, detached.snapshot.run.root.cost_cap_usd);
  });
}

function validateConfiguredReservation(
  connection: Database.Database,
  prepared: PreparedConfiguredLaunch,
): void {
  const settings = readConfig(connection);
  const snapshot = prepared.snapshot;
  const provider = snapshot.run.provider;
  const policy = snapshot.pricing.policy;
  if (
    (provider.provider !== 'openai' &&
      provider.provider !== 'anthropic' &&
      provider.provider !== 'litellm') ||
    settings.default_provider.value !== provider.provider ||
    settings.default_model.value.trim() !== provider.model ||
    !replayablePricing(policy) ||
    strictV2Encode(policy).json !== strictV2Encode(prepared.pricingPolicy).json ||
    !validateStrictProviderCredentialScope(provider.credentialScope, {
      provider: provider.provider,
      baseUrl:
        provider.provider === 'litellm'
          ? settings.litellm_base_url.value.trim()
          : ENDPOINTS[provider.provider],
      apiKey: environmentKey(provider.provider),
    })
  )
    throw new ServiceError(
      'precondition',
      'Strict provider configuration changed before reservation',
    );
  const expected = configuredProvider(
    provider.provider,
    provider.model,
    snapshot.run.root.started_at!,
    {
      validThrough: policy.validThrough,
      maxInputTokens: policy.maxInputTokens,
    },
    settings.litellm_base_url.value.trim(),
  );
  const expectedRates =
    expected.pricingPolicy.version === 'catalog-bound-v1'
      ? expected.pricingPolicy
      : proxyRates(provider.model, policy.validFrom, policy.maxInputTokens);
  assertRetainedProxyRates(policy, expectedRates);
  if (
    strictV2Encode(provider).json !== strictV2Encode(expected.provider).json ||
    strictV2Encode(policy).json !== strictV2Encode(expected.pricingPolicy).json ||
    snapshot.pricing.inputUsdPerMillion !== expectedRates.inputUsdPerMillion ||
    snapshot.pricing.outputUsdPerMillion !== expectedRates.outputUsdPerMillion ||
    strictV2Encode(
      findProcedureForProfile(snapshot.run.root.procedure_id, snapshot.run.root.profile),
    ).json !== strictV2Encode(snapshot.run.procedure).json
  )
    throw new ServiceError(
      'precondition',
      'Strict provider or procedure changed before reservation',
    );
  assertCurrentPricingWindow(policy);
}

function assertCurrentPricingWindow(policy: StrictV2BoundedPricingPolicy): void {
  const today = new Date().toISOString().slice(0, 10);
  if (today < policy.validFrom || today > policy.validThrough)
    throw new ServiceError('precondition', 'Strict pricing is outside its validity window');
}

function assertRetainedProxyRates(
  policy: StrictV2BoundedPricingPolicy,
  rates: { inputUsdPerMillion: number; outputUsdPerMillion: number },
): void {
  if (policy.version === 'proxy-estimate-v1' && !verifyHistoricalStrictV2ProxyRates(policy, rates))
    throw new ServiceError('precondition', 'Strict proxy pricing has no retained catalog evidence');
}
