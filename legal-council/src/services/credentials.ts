/**
 * Provider API keys.
 *
 * The secret lives only in the OS keychain. SQLite keeps a hash and a label, so
 * the CLI can list which providers are configured without reading the secret.
 * The API reports presence only and never returns a key.
 */

import { redactError } from '../core/redact.js';
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import {
  createApiKey,
  deleteApiKey,
  getApiKeyByProvider,
  hasApiKeyForProvider,
  listApiKeys,
  updateApiKey,
} from '../db/api_keys.js';
import { getKeyStore } from '../engine/providers/keychain.js';
import type { ProviderFamily } from '../engine/providers/types.js';
import { ServiceError } from './errors.js';

/** Providers the run launcher can use. */
export const LAUNCH_PROVIDERS = ['openai', 'anthropic', 'litellm', 'mock'] as const;

/** One of the providers a run can use (what `default_provider` accepts). */
export type LaunchProvider = (typeof LAUNCH_PROVIDERS)[number];

export const ENV_NAMES: Record<string, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  litellm: 'LITELLM_API_KEY',
};

/** A provider's key from the environment, if set. The only environment read for provider keys. */
export function environmentKey(provider: string): string | undefined {
  const name = ENV_NAMES[provider];
  return name ? process.env[name] || undefined : undefined;
}

/**
 * This process's environment for a worker that calls `provider`, without the keys of the other
 * providers. An empty key is left out too. The mock provider gets no key.
 */
export function providerWorkerEnvironment(provider: LaunchProvider): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  for (const [id, name] of Object.entries(ENV_NAMES)) {
    if (id !== provider || !environment[name]) delete environment[name];
  }
  return environment;
}

/** Longest key accepted; provider keys are far shorter. */
const MAX_KEY_LENGTH = 1024;
const MAX_LABEL_LENGTH = 200;
// A key goes into an Authorization header: a space or line break would split it, and fetch then
// quotes the rest of the key in its error text. Printable ASCII without spaces only.
const KEY_CHARACTERS = /^[\x21-\x7e]+$/;

/** Why a key cannot be sent, without quoting it; null when it can. */
function keyShapeProblem(key: string): string | null {
  if (key.length > MAX_KEY_LENGTH) return `it is longer than ${MAX_KEY_LENGTH} characters`;
  if (!KEY_CHARACTERS.test(key)) return 'it must be printable ASCII with no spaces or line breaks';
  return null;
}

/**
 * A provider's key from the environment, for a call. A key that cannot go into a header is refused
 * with a precondition error that does not quote it.
 */
export function environmentKeyForCall(provider: string): string | undefined {
  const key = environmentKey(provider);
  const problem = key === undefined ? null : keyShapeProblem(key);
  if (problem) {
    throw new ServiceError(
      'precondition',
      `The ${provider} credential in ${ENV_NAMES[provider]} is not usable: ${problem}. Fix the variable, or store the key again with lc keys set ${provider}.`,
    );
  }
  return key;
}

/** A named environment variable (the `env:NAME` key input), if set. */
export function environmentValue(name: string): string | undefined {
  return process.env[name] || undefined;
}

/** LEGAL_COUNCIL_MODEL: an override of the model AI drafting uses, if set. */
export function environmentDraftingModel(): string | undefined {
  return process.env.LEGAL_COUNCIL_MODEL || undefined;
}

export const KNOWN_PROVIDERS = [
  'openai',
  'anthropic',
  'litellm',
  'gemini',
  'mistral',
  'ollama',
] as const;

export function isLaunchProvider(value: string): value is LaunchProvider {
  return (LAUNCH_PROVIDERS as readonly string[]).includes(value);
}

/** Used in messages for providers without a fixed environment variable. */
const GENERIC_ENV_NAME = 'the provider environment variable';

/**
 * Environment variables this process filled from the keychain. They follow later key changes, and
 * the status reports them as keychain keys rather than as keys from the user's environment.
 */
const loadedFromKeychain = new Set<string>();

export interface ProviderStatus {
  id: string;
  key_configured: boolean;
  /** Where the key comes from, never the key itself. */
  source: 'environment' | 'keychain' | 'none';
}

export function isKnownProvider(provider: string): provider is (typeof KNOWN_PROVIDERS)[number] {
  return (KNOWN_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * A keychain failure as a precondition error that says what to do. `describe` gets the reason.
 * The keychain error is the cause. Neither holds `key` or anything shaped like a key.
 */
function keychainFailure(
  error: unknown,
  describe: (reason: string) => string,
  key?: string,
): ServiceError {
  const cause = redactError(error, key);
  return new ServiceError('precondition', describe(cause.message), { cause });
}

/**
 * Validate an API key format (lightweight check, not exhaustive).
 */
export function validateKeyFormat(provider: ProviderFamily | string, key: string): string | null {
  // Ollama doesn't need an API key (it's local)
  if (provider === 'ollama') {
    return null;
  }

  switch (provider) {
    case 'anthropic':
      if (!key || key.trim().length === 0 || !key.startsWith('sk-ant-')) {
        return "API key is empty or invalid. Anthropic keys should start with 'sk-ant-'.";
      }
      return null;
    case 'openai':
      if (!key || key.trim().length === 0 || !key.startsWith('sk-')) {
        return "API key is empty or invalid. OpenAI keys should start with 'sk-'.";
      }
      return null;
    case 'gemini':
      if (!key || key.trim().length === 0 || !key.startsWith('AIza')) {
        return "API key is empty or invalid. Gemini keys should start with 'AIza...'.";
      }
      return null;
    case 'mistral':
      if (
        !key ||
        key.trim().length === 0 ||
        (!key.startsWith('sk.ml-') && !key.startsWith('sk.mlt.'))
      ) {
        return "API key is empty or invalid. Mistral keys should start with 'sk.ml-'.";
      }
      return null;
    default:
      return null;
  }
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/**
 * Store a key in the keychain and record its hash and label in the database.
 * Fails when the keychain is unavailable: a key that is only hashed cannot be used.
 */
export async function storeProviderKey(
  db: Database.Database,
  provider: string,
  key: string,
  label?: string,
): Promise<{ provider: string; key_hash_prefix: string }> {
  if (!isKnownProvider(provider)) {
    throw new ServiceError(
      'validation',
      `Unknown provider: "${provider}". Valid: ${KNOWN_PROVIDERS.join(', ')}`,
    );
  }
  const trimmed = key.trim();
  if (!trimmed) throw new ServiceError('validation', 'The key is empty');
  const shape = keyShapeProblem(trimmed);
  if (shape) throw new ServiceError('validation', `Key validation failed: ${shape}.`);
  if (label !== undefined && label.length > MAX_LABEL_LENGTH) {
    throw new ServiceError(
      'validation',
      `The label must be at most ${MAX_LABEL_LENGTH} characters`,
    );
  }
  const problem = validateKeyFormat(provider, trimmed);
  if (problem) throw new ServiceError('validation', `Key validation failed: ${problem}`);
  try {
    await getKeyStore().set(provider, trimmed);
  } catch (err) {
    throw keychainFailure(
      err,
      (reason) =>
        `The OS keychain is unavailable, so the key was not stored (${reason}). Unlock the keychain and try again, or set ${ENV_NAMES[provider] ?? GENERIC_ENV_NAME} instead.`,
      trimmed,
    );
  }
  const envName = ENV_NAMES[provider];
  if (envName && loadedFromKeychain.has(envName)) process.env[envName] = trimmed;
  const hash = hashKey(trimmed);
  const existing = getApiKeyByProvider(db, provider);
  if (existing) {
    updateApiKey(db, existing.id, { key_hash: hash, label });
  } else {
    createApiKey(db, { provider, key_hash: hash, label });
  }
  return { provider, key_hash_prefix: hash.slice(0, 16) };
}

/**
 * Whether the keychain holds a key for the provider. Callers get presence only.
 * Throws a validation error for an unknown provider, and a precondition error when the keychain cannot be read.
 */
export async function hasStoredKey(provider: string): Promise<boolean> {
  if (!isKnownProvider(provider)) {
    throw new ServiceError(
      'validation',
      `Unknown provider: "${provider}". Valid: ${KNOWN_PROVIDERS.join(', ')}`,
    );
  }
  try {
    return (await getKeyStore().get(provider)) !== undefined;
  } catch (err) {
    throw keychainFailure(
      err,
      (reason) =>
        `Could not read the OS keychain for ${provider} (${reason}). Unlock the keychain, or set ${ENV_NAMES[provider] ?? GENERIC_ENV_NAME} for this session.`,
    );
  }
}

/**
 * Remove a provider's key from the keychain and its record from the database.
 * Returns false when no key is recorded or the provider is unknown. When the keychain
 * cannot delete the key, nothing is removed and a precondition error says so.
 */
export async function removeProviderKey(db: Database.Database, provider: string): Promise<boolean> {
  if (!isKnownProvider(provider)) return false;
  const existing = getApiKeyByProvider(db, provider);
  if (!existing) return false;
  try {
    await getKeyStore().delete(provider);
  } catch (err) {
    throw keychainFailure(
      err,
      (reason) =>
        `Could not remove the ${provider} key from the OS keychain (${reason}), so it is still stored. Unlock the keychain and try again.`,
    );
  }
  const envName = ENV_NAMES[provider];
  if (envName && loadedFromKeychain.delete(envName)) delete process.env[envName];
  return deleteApiKey(db, existing.id);
}

/**
 * Copy keychain keys into this process's environment for providers that have no
 * environment variable set. Nothing is written to disk; the provider layer reads
 * the variables when it calls a model.
 *
 * Idempotent: a variable that is already set, by the user or by an earlier call, is
 * left as it is and its keychain entry is not read again. Calling this again changes nothing.
 *
 * `providerInUse` is the provider the caller is about to use (the run's provider, or openai for
 * AI drafting). If the keychain cannot be read for it while it has a recorded key and no
 * environment variable, that is a precondition error that says to unlock the keychain or
 * set the variable, with the keychain error as its cause; it is not reported as a missing
 * key. A recorded key that the keychain does not hold is a precondition error too, which says to
 * enter the key again. Another provider is skipped in both cases, with a warning when its entry
 * cannot be read, so an entry the caller does not need cannot block it.
 *
 * `log` (optional) is an injection point so the API server can route warnings through its
 * logger instead of writing to the console behind the server's back.
 */
export async function loadProviderKeysIntoEnvironment(
  db: Database.Database,
  providerInUse: LaunchProvider,
  log: (message: string) => void = () => {},
): Promise<void> {
  if (providerInUse === 'mock') return;
  for (const provider of LAUNCH_PROVIDERS) {
    const envName = ENV_NAMES[provider];
    if (!envName) continue;
    if (process.env[envName]) continue;
    if (!getApiKeyByProvider(db, provider)) continue;
    let key: string | undefined;
    try {
      key = await getKeyStore().get(provider);
    } catch (err) {
      const failure = keychainFailure(
        err,
        (reason) =>
          `Could not read the OS keychain for ${provider} (${reason}). Unlock the keychain, or set ${envName} for this session.`,
      );
      if (provider === providerInUse) throw failure;
      log(`Warning: ${failure.message}`);
      continue;
    }
    if (key) {
      process.env[envName] = key;
      loadedFromKeychain.add(envName);
    } else if (provider === providerInUse) {
      throw new ServiceError(
        'precondition',
        `The ${provider} key is not in the OS keychain, although one was stored before. Enter it again in Settings or with lc keys set ${provider}, or set ${envName} for this session.`,
      );
    }
  }
}

export function providerStatuses(db: Database.Database): ProviderStatus[] {
  return KNOWN_PROVIDERS.map((id) => {
    const envName = ENV_NAMES[id];
    if (envName && process.env[envName] && !loadedFromKeychain.has(envName)) {
      return { id, key_configured: true, source: 'environment' as const };
    }
    if (hasApiKeyForProvider(db, id)) {
      return { id, key_configured: true, source: 'keychain' as const };
    }
    return { id, key_configured: false, source: 'none' as const };
  });
}

/** Stored provider-key metadata for CLI display; never includes the underlying secret. */
export function listProviderKeyRecords(db: Database.Database) {
  return listApiKeys(db);
}
