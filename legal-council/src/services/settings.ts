/**
 * Non-secret settings and disclaimer state, persisted in app_state.
 *
 * Environment values override stored values, except that the global budget
 * environment value can only lower the stored or default budget. Environment
 * values pass the same validation as stored ones; an invalid one is an error.
 */

import type Database from 'better-sqlite3';
import { getAppState, getAppStateEntries, setAppState, deleteAppState } from '../db/app-state.js';
import { assertWithinGlobalBudget, GlobalBudgetExceeded } from '../db/global-budget-check.js';
import { parseGlobalBudget } from '../types/global-budget.js';
import { isLoopbackHost } from '../types/loopback-host.js';
import { ServiceError } from './errors.js';
import { localhostProxySuggestion } from './localhost-proxy.js';
import { environmentDraftingModel, LAUNCH_PROVIDERS, providerStatuses } from './credentials.js';

export interface ConfigEntry {
  key: string;
  default: string;
  description: string;
  /** Values that must not be echoed in full. */
  sensitive?: boolean;
}

export const CONFIG_KEYS: ConfigEntry[] = [
  {
    key: 'default_provider',
    default: 'openai',
    description: 'Default AI provider',
    sensitive: true,
  },
  {
    key: 'default_model',
    default: '',
    description:
      'Model used for runs (required except for mock). For LiteLLM, the model name configured on the proxy.',
    sensitive: true,
  },
  {
    key: 'litellm_base_url',
    default: '',
    description:
      'LiteLLM proxy URL, e.g. http://127.0.0.1:4000 (not localhost, which can reach another program on ::1). Used when default_provider is litellm.',
  },
  {
    key: 'cost_cap_multiplier',
    default: '1.5',
    description: 'Cost cap multiplier (over estimate)',
  },
  {
    key: 'global_budget_usd',
    default: '50',
    description:
      'Estimated total of the cost caps allowed across simultaneously running simulations (USD). Costs are estimates from the price table, not provider charges.',
  },
];

export type ConfigValues = Record<string, string>;

function envName(key: string): string {
  return `LC_CONFIG_${key.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

function storageKey(key: string): string {
  return `config.${key}`;
}

function entryFor(key: string): ConfigEntry {
  const entry = CONFIG_KEYS.find((e) => e.key === key);
  if (!entry) {
    throw new ServiceError(
      'validation',
      `Unknown config key "${key}". Valid keys: ${CONFIG_KEYS.map((e) => e.key).join(', ')}`,
    );
  }
  return entry;
}

/** Whether a value is set by the environment, stored, or the default. */
export interface ConfigReading {
  value: string;
  source: 'environment' | 'stored' | 'default';
}

export function readConfig(db: Database.Database): Record<string, ConfigReading> {
  const result: Record<string, ConfigReading> = {};
  const storedValues = getAppStateEntries(
    db,
    CONFIG_KEYS.map((entry) => storageKey(entry.key)),
  );
  for (const entry of CONFIG_KEYS) {
    const fromEnv = readEnvOverride(entry.key);
    const storedValue = storedValues.get(storageKey(entry.key));
    if (entry.key === 'global_budget_usd') {
      const raw: unknown = storedValue === undefined ? entry.default : storedValue;
      if (typeof raw !== 'string') {
        throw new ServiceError(
          'validation',
          'Invalid global budget: stored value must be a decimal string greater than 0 and at most 10000',
        );
      }
      const authoritative = validateConfigValue(entry.key, raw);
      if (fromEnv !== undefined) {
        if (parseGlobalBudget(fromEnv) < parseGlobalBudget(authoritative)) {
          result[entry.key] = { value: fromEnv, source: 'environment' };
          continue;
        }
      }
      result[entry.key] = {
        value: authoritative,
        source: storedValue === undefined ? 'default' : 'stored',
      };
      continue;
    }
    if (fromEnv !== undefined) {
      result[entry.key] = { value: fromEnv, source: 'environment' };
      continue;
    }
    if (storedValue !== undefined && typeof storedValue !== 'string') {
      throw new ServiceError('validation', `Invalid ${entry.key}: stored value must be a string`);
    }
    if (storedValue !== undefined) {
      result[entry.key] = { value: storedValue, source: 'stored' };
      continue;
    }
    result[entry.key] = { value: entry.default, source: 'default' };
  }
  return result;
}

/**
 * Keys whose environment value is validated like a stored one. Other keys stay raw: the launch
 * checks the provider and the model itself.
 */
const VALIDATED_ENV_KEYS = new Set(['litellm_base_url', 'global_budget_usd']);

/**
 * Keys whose invalid environment value is ignored: settings then show, and estimates use, the
 * stored or default value, and GET /settings still answers.
 */
const IGNORED_INVALID_ENV_KEYS = new Set(['cost_cap_multiplier']);

/** The environment value for a key, or undefined when the variable is unset. */
function readEnvOverride(key: string): string | undefined {
  const name = envName(key);
  const raw = process.env[name];
  if (raw !== undefined && IGNORED_INVALID_ENV_KEYS.has(key)) {
    try {
      return validateConfigValue(key, raw, name);
    } catch {
      return undefined;
    }
  }
  if (raw === undefined || !VALIDATED_ENV_KEYS.has(key)) return raw;
  // The value is never echoed: an environment URL may carry credentials.
  return validateConfigValue(key, raw, name);
}

/**
 * The model AI drafting calls: `mock` for the mock provider, otherwise LEGAL_COUNCIL_MODEL when set,
 * else default_model. Empty when no model is configured. Drafting, its disclosure and GET /settings
 * all read it here.
 */
export function effectiveDraftingModel(settings: Record<string, ConfigReading>): string {
  if (settings.default_provider.value === 'mock') return 'mock';
  return environmentDraftingModel()?.trim() || settings.default_model.value.trim();
}

/** Flat key → effective value map, for CLI output. */
export function effectiveConfig(db: Database.Database): ConfigValues {
  const readings = readConfig(db);
  return Object.fromEntries(Object.entries(readings).map(([key, r]) => [key, r.value]));
}

function validateGlobalBudget(value: string, shown: string): void {
  try {
    parseGlobalBudget(value);
  } catch {
    throw new ServiceError(
      'validation',
      `Invalid global budget${shown} (must be a decimal number greater than 0 and at most 10000)`,
    );
  }
}

const MAX_BASE_URL_LENGTH = 2048;

// eslint-disable-next-line no-control-regex -- control characters are what this refuses
const UNSAFE_URL_CHARS = /[?#\\\u0000-\u001f\u007f-\u009f]/;

/**
 * An empty value, an https URL, or an http URL to a loopback proxy; never embedded credentials.
 * Messages never quote the value: an unparseable URL can still carry credentials or a key.
 */
function validateLitellmBaseUrl(value: string, origin: string): void {
  if (value === '') return;
  // Checked on the raw text: URL parsing drops an empty "#" or "?" and turns "\\" into "/", and
  // the client appends /chat/completions to the text, so a query or fragment would move the call.
  if (value.length > MAX_BASE_URL_LENGTH || UNSAFE_URL_CHARS.test(value)) {
    throw new ServiceError(
      'validation',
      `Invalid litellm_base_url${origin}: it must be at most ${MAX_BASE_URL_LENGTH} characters, with no query, fragment, backslash or control characters. A path prefix such as /litellm/v1 is fine.`,
    );
  }
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    /* reported below */
  }
  if (!url || !['http:', 'https:'].includes(url.protocol)) {
    throw new ServiceError(
      'validation',
      `Invalid litellm_base_url${origin}. Use an http or https URL, e.g. http://127.0.0.1:4000`,
    );
  }
  if (url.username || url.password) {
    throw new ServiceError(
      'validation',
      `Invalid litellm_base_url${origin}: it must not contain credentials. Store the proxy key with lc keys set litellm.`,
    );
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new ServiceError(
      'validation',
      `Invalid litellm_base_url${origin}. Plain http is only allowed for a loopback proxy (localhost, 127.0.0.0/8, ::1); use https for any other host.`,
    );
  }
}

/** A plain decimal such as 1.5 or 2: no units, exponent or hex. */
const DECIMAL = /^\d+(\.\d+)?$/;

const MAX_MODEL_NAME = 200;

/**
 * Check a value without storing it. Returns the value that would be stored. Error messages quote
 * the value, or for an environment value name the variable instead. default_model and
 * litellm_base_url are never quoted.
 */
export function validateConfigValue(key: string, rawValue: string, envVar?: string): string {
  entryFor(key);
  const origin = envVar ? ` from ${envVar}` : '';
  const shown = envVar ? origin : `: "${rawValue}"`;
  const value = rawValue.trim();
  switch (key) {
    case 'cost_cap_multiplier': {
      const n = DECIMAL.test(value) ? Number(value) : Number.NaN;
      if (!Number.isFinite(n) || n <= 0 || n > 10)
        throw new ServiceError(
          'validation',
          `Invalid cost cap multiplier${shown} (must be a number greater than 0 and at most 10)`,
        );
      break;
    }
    case 'default_provider':
      // The provider runs use; keys for other providers can still be stored.
      if (!(LAUNCH_PROVIDERS as readonly string[]).includes(value)) {
        throw new ServiceError(
          'validation',
          `Invalid default_provider${shown}. Valid: ${LAUNCH_PROVIDERS.join(', ')}`,
        );
      }
      break;
    case 'default_model':
      // The model name is sensitive, so the message does not quote it.
      if (value.length > MAX_MODEL_NAME)
        throw new ServiceError(
          'validation',
          `Invalid default_model${origin}: it must be at most ${MAX_MODEL_NAME} characters`,
        );
      break;
    case 'litellm_base_url':
      validateLitellmBaseUrl(value, origin);
      break;
    case 'global_budget_usd': {
      validateGlobalBudget(value, shown);
      break;
    }
  }
  return value;
}

/** Validate and store several settings in one transaction; returns the stored value per key. */
export function setConfigValues(
  db: Database.Database,
  entries: Array<[string, string]>,
): Record<string, string> {
  const updated: Record<string, string> = {};
  db.transaction(() => {
    for (const [key, value] of entries) {
      updated[key] = storeConfigValue(db, key, value);
    }
  }).immediate();
  return updated;
}

export function setConfigValue(db: Database.Database, key: string, rawValue: string): string {
  return db.transaction(() => storeConfigValue(db, key, rawValue)).immediate();
}

function assertBudgetCoversReservations(db: Database.Database, budget: string): void {
  try {
    assertWithinGlobalBudget(db, 0, parseGlobalBudget(budget));
  } catch (error) {
    if (!(error instanceof GlobalBudgetExceeded)) throw error;
    throw new ServiceError(
      'budget_exceeded',
      `The global budget cannot be lower than ${error.reservedUsd} USD reserved by running simulations.`,
    );
  }
}

function storeConfigValue(db: Database.Database, key: string, rawValue: string): string {
  const stored = validateConfigValue(key, rawValue);
  if (key === 'global_budget_usd') assertBudgetCoversReservations(db, stored);
  setAppState(db, storageKey(key), stored);
  return stored;
}

/** Remove a stored value (one key, or all keys when omitted). */
export function resetConfigValue(db: Database.Database, key?: string): void {
  db.transaction(() => {
    if (!key || key === 'global_budget_usd') {
      assertBudgetCoversReservations(db, entryFor('global_budget_usd').default);
    }
    if (key) {
      entryFor(key);
      deleteAppState(db, storageKey(key));
      return;
    }
    for (const entry of CONFIG_KEYS) deleteAppState(db, storageKey(entry.key));
  }).immediate();
}

// ─── Disclaimer ──────────────────────────────────────────────────────────────

/** Key used in app_state for the disclaimer acceptance state. */
const DISCLAIMER_KEY = 'disclaimer.state';

export interface DisclaimerState {
  version: string;
  provider: string;
  textHash: string;
  lastShown: string;
}

export function loadDisclaimerState(db: Database.Database): DisclaimerState | undefined {
  return getAppState<DisclaimerState>(db, DISCLAIMER_KEY);
}

export function saveDisclaimerState(db: Database.Database, state: DisclaimerState): void {
  setAppState(db, DISCLAIMER_KEY, state);
}

// ─── Settings view (single response projection) ─────────────────────────────

/** Build the /settings GET response shape in one place. */
export function settingsView(db: Database.Database): {
  config: Record<string, string>;
  config_sources: Record<string, string>;
  providers: Array<{ id: string; key_configured: boolean; source: string }>;
  disclaimer_acknowledged: boolean;
  drafting_model: string;
  litellm_base_url_suggestion: string | null;
} {
  const readings = readConfig(db);
  const config = Object.fromEntries(
    Object.entries(readings).map(([key, reading]) => [key, reading.value]),
  );
  const config_sources = Object.fromEntries(
    Object.entries(readings).map(([key, reading]) => [key, reading.source]),
  );
  return {
    config,
    config_sources,
    providers: providerStatuses(db),
    disclaimer_acknowledged: Boolean(loadDisclaimerState(db)),
    drafting_model: effectiveDraftingModel(readings),
    litellm_base_url_suggestion: localhostProxySuggestion(readings.litellm_base_url.value) ?? null,
  };
}
