import { describe, expect, it } from 'vitest';
import {
  deriveStrictProviderCredentialScope,
  validateStrictProviderCredentialScope,
} from '../../src/services/strict-provider-credential-scope.js';

const input = {
  provider: 'openai' as const,
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-example-private-key',
};

describe('strict provider credential scope', () => {
  it('derives a stable opaque, versioned scope without exposing the key or endpoint', () => {
    const scope = deriveStrictProviderCredentialScope(input);
    expect(scope).toMatch(/^strict-provider-scope-v1:[0-9a-f]{64}$/);
    expect(scope).toBe(deriveStrictProviderCredentialScope({ ...input }));
    expect(scope).not.toContain(input.apiKey);
    expect(scope).not.toContain(input.baseUrl);
    expect(validateStrictProviderCredentialScope(scope, input)).toBe(true);
  });

  it('binds provider, endpoint and the exact effective key', () => {
    const scope = deriveStrictProviderCredentialScope(input);
    for (const changed of [
      { ...input, provider: 'anthropic' as const },
      { ...input, baseUrl: 'https://another.example/v1' },
      { ...input, baseUrl: 'https://api.openai.com/v2' },
      { ...input, apiKey: 'sk-another-private-key' },
      { ...input, apiKey: ` ${input.apiKey}` },
    ]) {
      expect(deriveStrictProviderCredentialScope(changed)).not.toBe(scope);
      expect(validateStrictProviderCredentialScope(scope, changed)).toBe(false);
    }
    expect(deriveStrictProviderCredentialScope({ ...input, baseUrl: `${input.baseUrl}/` })).toBe(
      scope,
    );
  });

  it('distinguishes an unauthenticated LiteLLM proxy from a keyed proxy', () => {
    const proxy = { provider: 'litellm' as const, baseUrl: 'http://localhost:4000' };
    const anonymous = deriveStrictProviderCredentialScope(proxy);
    expect(validateStrictProviderCredentialScope(anonymous, proxy)).toBe(true);
    expect(deriveStrictProviderCredentialScope({ ...proxy, apiKey: 'proxy-key' })).not.toBe(
      anonymous,
    );
    expect(
      validateStrictProviderCredentialScope(anonymous, { ...proxy, apiKey: 'proxy-key' }),
    ).toBe(false);
  });

  it('preserves the mock snapshot convention and rejects credentials for mock', () => {
    const mock = { provider: 'mock' as const, baseUrl: '' };
    expect(deriveStrictProviderCredentialScope(mock)).toBe('');
    expect(validateStrictProviderCredentialScope('', mock)).toBe(true);
    expect(validateStrictProviderCredentialScope('scope', mock)).toBe(false);
    expect(() => deriveStrictProviderCredentialScope({ ...mock, apiKey: 'secret' })).toThrow();
    expect(() =>
      deriveStrictProviderCredentialScope({ ...mock, baseUrl: input.baseUrl }),
    ).toThrow();
  });

  it.each([
    'https://user:pass@example.test/v1',
    'https://example.test/v1?token=secret',
    'https://example.test/v1?',
    'https://example.test/v1#',
    'https://example.test/opaque',
    'https://secret.example.test/v1',
    'https://example.test/v1/../v1',
    'https://EXAMPLE.test/v1',
    'https://example.test:443/v1',
    ' https://example.test/v1',
    'https://example.test\\@attacker.test/v1',
    'ftp://example.test/v1',
    `https://example.test/${'x'.repeat(2048)}`,
  ])('rejects unsafe or noncanonical endpoint %s', (baseUrl) => {
    expect(() => deriveStrictProviderCredentialScope({ ...input, baseUrl })).toThrow(
      'Invalid strict provider credential scope input',
    );
    expect(validateStrictProviderCredentialScope('anything', { ...input, baseUrl })).toBe(false);
  });

  it('rejects missing, blank and oversized credentials without including secrets in errors', () => {
    for (const apiKey of [undefined, '', ' ', 'x'.repeat(16385)]) {
      try {
        deriveStrictProviderCredentialScope({ ...input, apiKey });
        expect.fail('expected invalid input');
      } catch (error) {
        expect((error as Error).message).toBe('Invalid strict provider credential scope input');
      }
    }
    expect(() =>
      deriveStrictProviderCredentialScope({ ...input, provider: 'litellm', apiKey: '' }),
    ).toThrow();
  });

  it('rejects malformed, legacy and tampered scopes', () => {
    const scope = deriveStrictProviderCredentialScope(input);
    for (const bad of [
      undefined,
      null,
      '',
      'account:1',
      scope.toUpperCase(),
      `${scope}0`,
      scope.slice(0, -1) + (scope.endsWith('0') ? '1' : '0'),
    ]) {
      expect(validateStrictProviderCredentialScope(bad, input)).toBe(false);
    }
  });
});
