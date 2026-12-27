import { createHash, timingSafeEqual } from 'node:crypto';
import { isLoopbackHost } from '../types/loopback-host.js';
import type { ProviderSnapshot } from '../types/run-store.js';

type ScopeInput = {
  provider: ProviderSnapshot['provider'];
  baseUrl: string;
  apiKey?: string;
};

const PREFIX = 'strict-provider-scope-v1:';
const MAX_URL_LENGTH = 2048;
const MAX_KEY_LENGTH = 16384;
const SCOPE_PATTERN = /^strict-provider-scope-v1:[0-9a-f]{64}$/;

function invalid(): never {
  throw new Error('Invalid strict provider credential scope input');
}

function endpoint(baseUrl: unknown): string {
  if (
    typeof baseUrl !== 'string' ||
    baseUrl.length === 0 ||
    baseUrl.length > MAX_URL_LENGTH ||
    baseUrl.trim() !== baseUrl ||
    [...baseUrl].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 32 || code === 127 || '\\?#'.includes(character);
    })
  )
    return invalid();

  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return invalid();
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) ||
    url.username ||
    url.password ||
    !/^\/(?:v\d+\/?|)$/.test(url.pathname) ||
    /(?:api[_-]?key|token|secret|password|credential|bearer|sk-)/i.test(url.hostname)
  )
    return invalid();

  const canonical = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  if (baseUrl !== canonical && baseUrl !== `${canonical}/`) return invalid();
  return canonical;
}

/**
 * Derives an opaque scope from the exact effective key, not the keychain's recorded hash.
 * This isolated helper neither resolves credentials nor authorizes a launch or resume.
 * The digest is an identifier, not a password hash; low-entropy keys can be guessed offline.
 */
export function deriveStrictProviderCredentialScope(input: ScopeInput): string {
  if (!input || typeof input !== 'object') return invalid();
  const { provider, baseUrl, apiKey } = input;
  if (provider === 'mock') {
    if (baseUrl !== '' || apiKey !== undefined) return invalid();
    return '';
  }
  if (!['openai', 'anthropic', 'litellm'].includes(provider)) return invalid();
  const canonicalEndpoint = endpoint(baseUrl);
  if (
    apiKey !== undefined &&
    (typeof apiKey !== 'string' ||
      apiKey.length === 0 ||
      apiKey.length > MAX_KEY_LENGTH ||
      apiKey.trim().length === 0)
  )
    return invalid();
  if (provider !== 'litellm' && apiKey === undefined) return invalid();

  const keyFingerprint =
    apiKey === undefined ? null : createHash('sha256').update(apiKey, 'utf8').digest('hex');
  const material = JSON.stringify([
    'legal-council/strict-provider-scope/v1',
    provider,
    canonicalEndpoint,
    keyFingerprint,
  ]);
  return PREFIX + createHash('sha256').update(material, 'utf8').digest('hex');
}

/** Validates a persisted scope against freshly resolved effective provider settings. */
export function validateStrictProviderCredentialScope(scope: unknown, input: ScopeInput): boolean {
  try {
    const expected = deriveStrictProviderCredentialScope(input);
    if (expected === '') return scope === '';
    if (typeof scope !== 'string' || !SCOPE_PATTERN.test(scope)) return false;
    return timingSafeEqual(Buffer.from(scope, 'utf8'), Buffer.from(expected, 'utf8'));
  } catch {
    return false;
  }
}
