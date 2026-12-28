/**
 * The one provider factory for simulation runs: the model a launch calls, built from settings.
 * Endpoints, keys (from the environment, copied from the keychain by credentials.ts) and request
 * defaults are decided here and nowhere else.
 */

import {
  ENV_NAMES,
  environmentKeyForCall,
  loadProviderKeysIntoEnvironment,
} from './credentials.js';
import {
  effectiveDraftingModel,
  readConfig,
  validateConfigValue,
  type ConfigReading,
} from './settings.js';
import { ServiceError } from './errors.js';
import { DEFAULT_MAX_OUTPUT_TOKENS } from './run-setup.js';
import { OpenAICompatibleAgentProvider } from '../engine/turn-resolution.js';
import { MockAgentProvider } from '../engine/providers/mock-provider.js';
import { findModelEntry } from '../engine/providers/models.js';
import type { AgentProvider } from '../engine/providers/types.js';
import type Database from 'better-sqlite3';
import type { LaunchProvider } from './credentials.js';

/** The model port a launch calls. */
export type RunModel = AgentProvider;

/** One provider call may take up to this long before it is abandoned. */
const PROVIDER_CALL_TIMEOUT_MS = 10 * 60_000;

export const DIRECT_ENDPOINTS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
};

/** Where and how AI drafting calls the model: the same endpoint and key rules as runs. */
type DraftingTarget =
  | {
      provider: 'openai' | 'anthropic' | 'litellm';
      baseUrl: string;
      model: string;
      apiKey?: string;
    }
  | {
      provider: 'mock';
      baseUrl: '';
      model: 'mock';
    };

/**
 * The one place provider keys are primed from the keychain into the environment. Launches and
 * drafting both go through it, so the keychain lookup has a single implementation.
 */
export function primeProviderKeys(
  db: Database.Database,
  provider: string,
  log: (message: string) => void = () => {},
): Promise<void> {
  return loadProviderKeysIntoEnvironment(db, provider as LaunchProvider, log);
}

/**
 * The endpoint, model and key AI drafting uses, from settings. Refuses a provider drafting does not
 * support, and a missing key, before any document text leaves the process.
 */
export async function draftingTargetFromSettings(
  db: Database.Database,
  log: (message: string) => void = () => {},
  expectedDestination?: { provider: string; baseUrl: string; model: string },
): Promise<DraftingTarget> {
  const settings = readConfig(db);
  const provider = settings.default_provider.value;
  const baseUrl =
    provider === 'mock'
      ? ''
      : provider === 'litellm'
        ? settings.litellm_base_url.value.trim()
        : DIRECT_ENDPOINTS[provider];
  // Stored values are not checked again on read; refuse one an earlier build accepted.
  if (provider === 'litellm') validateConfigValue('litellm_base_url', baseUrl);
  const model = effectiveDraftingModel(settings);
  if (
    expectedDestination &&
    (expectedDestination.provider !== provider ||
      expectedDestination.baseUrl !== baseUrl ||
      expectedDestination.model !== model)
  ) {
    throw new ServiceError(
      'consent_required',
      'The AI drafting destination changed (provider, endpoint or model). Refresh settings and confirm the current destination before trying again.',
    );
  }
  if (provider === 'mock') return { provider, baseUrl: '', model: 'mock' };
  if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'litellm') {
    throw new ServiceError(
      'precondition',
      `AI drafting cannot use provider "${provider}". Change it in Settings or draft locally.`,
    );
  }
  if (!model) {
    throw new ServiceError(
      'precondition',
      'No model is selected. Set the default model in Settings, or run lc config set default_model <model>.',
    );
  }
  if (!baseUrl) {
    throw new ServiceError(
      'precondition',
      'LiteLLM is selected but no proxy URL is set. Set it in Settings, or run lc config set litellm_base_url <url>.',
    );
  }
  await primeProviderKeys(db, provider, log);
  const apiKey = environmentKeyForCall(provider);
  if (!apiKey && provider !== 'litellm') {
    throw new ServiceError(
      'precondition',
      `No ${provider} key is configured. Run lc keys set ${provider}, or set ${ENV_NAMES[provider]}.`,
    );
  }
  return { provider, baseUrl, model, apiKey };
}

/**
 * Refuses a LiteLLM model whose last segment is `mock`. The price table resolves it to the free
 * offline entry, so a new run would estimate, reserve and record its catalogue cost as zero.
 * Stored runs still replay: only new setups and launches call this.
 */
export function assertPricedProxyModel(provider: string, model: string): void {
  if (provider === 'litellm' && model.slice(model.lastIndexOf('/') + 1) === 'mock')
    throw new ServiceError(
      'precondition',
      `The LiteLLM model "${model}" matches the free offline mock price. Choose the model the proxy routes to in Settings, or use the mock provider for offline runs.`,
    );
}

/**
 * The output budget run calls send for this model: the catalogue's per-model override
 * when present, otherwise the default cap. Estimates and launches share it.
 */
export function runOutputTokens(model: string): number {
  return findModelEntry(model)?.runRequest?.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
}

/**
 * The provider and model chosen in settings (default_provider, default_model, litellm_base_url).
 * Throws a precondition error, before anything runs, when the choice is incomplete.
 * Keys come from the environment, where loadProviderKeysIntoEnvironment copies keychain keys.
 */
export function modelFromSettings(settings: Record<string, ConfigReading>): RunModel {
  const provider = settings.default_provider.value;
  if (provider === 'mock') return new MockAgentProvider();
  const model = settings.default_model.value.trim();
  if (!model) {
    throw new ServiceError(
      'precondition',
      'No model is selected. Set the default model in Settings, or run lc config set default_model <model>.',
    );
  }

  // Per-model request defaults from the catalogue: a raised output budget and
  // endpoint-specific body fields. Enabling a model is data, not code.
  const maxTokens = runOutputTokens(model);
  const extraBody = findModelEntry(model)?.runRequest?.extraBody;

  if (provider === 'litellm')
    return litellmModel(settings.litellm_base_url.value, model, maxTokens, extraBody);
  return directModel(provider, model, maxTokens, extraBody);
}

function litellmModel(
  baseUrlSetting: string,
  model: string,
  maxTokens: number,
  extraBody: Record<string, unknown> | undefined,
): RunModel {
  const baseUrl = validateConfigValue('litellm_base_url', baseUrlSetting);
  if (!baseUrl) {
    throw new ServiceError(
      'precondition',
      'LiteLLM is selected but no proxy URL is set. Set it in Settings, or run lc config set litellm_base_url <url>.',
    );
  }
  return new OpenAICompatibleAgentProvider({
    label: 'litellm',
    baseUrl,
    model,
    // Optional: a proxy started without a master key accepts unauthenticated requests.
    apiKey: environmentKeyForCall('litellm'),
    maxTokens,
    timeoutMs: PROVIDER_CALL_TIMEOUT_MS,
    // A redirect would resend the key and the case text to another URL.
    rejectRedirects: true,
    // Streaming survives proxies that cut a long silent non-streaming call (an empty
    // HTTP 502 at about four minutes); the proxy still reports usage in the stream.
    stream: true,
    ...(extraBody ? { extraBody } : {}),
  });
}

function directModel(
  provider: string,
  model: string,
  maxTokens: number,
  extraBody: Record<string, unknown> | undefined,
): RunModel {
  const endpoint = DIRECT_ENDPOINTS[provider];
  if (!endpoint) {
    throw new ServiceError(
      'precondition',
      `Runs can use openai, anthropic, litellm or mock; the selected provider is "${provider}". Change it in Settings.`,
    );
  }
  const apiKey = environmentKeyForCall(provider);
  if (!apiKey) {
    throw new ServiceError(
      'precondition',
      `No ${provider} key is configured. Run lc keys set ${provider}, or set ${ENV_NAMES[provider]}.`,
    );
  }
  return new OpenAICompatibleAgentProvider({
    label: provider,
    baseUrl: endpoint,
    model,
    apiKey,
    maxTokens,
    timeoutMs: PROVIDER_CALL_TIMEOUT_MS,
    // A redirect would resend the key and the case text to another URL.
    rejectRedirects: true,
    // Current OpenAI models reject max_tokens.
    maxTokensField: provider === 'openai' ? 'max_completion_tokens' : 'max_tokens',
    stream: true,
    streamUsage: true,
    ...(extraBody ? { extraBody } : {}),
  });
}

/** The model chosen in settings, read fresh. */
export function providerFromSettings(db: Database.Database): RunModel {
  return modelFromSettings(readConfig(db));
}
