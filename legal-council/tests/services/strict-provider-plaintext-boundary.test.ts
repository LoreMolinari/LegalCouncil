import { describe, expect, it } from 'vitest';
import type { RunSnapshot } from '../../src/types/run-store.js';
import { bindStrictHttpTransport } from '../../src/services/strict-http-transport.js';
import {
  deriveStrictProviderCredentialScope,
  validateStrictProviderCredentialScope,
} from '../../src/services/strict-provider-credential-scope.js';

describe('strict provider plaintext endpoint boundary', () => {
  it.each([
    'http://localhost:4000/v1',
    'http://127.0.0.1:4000/v1',
    'http://[::1]:4000/v1',
    'https://proxy.example.test/v1',
  ])('accepts the supported endpoint %s', (baseUrl) => {
    const input = { provider: 'litellm' as const, baseUrl, apiKey: 'test-key' };
    const scope = deriveStrictProviderCredentialScope(input);
    expect(validateStrictProviderCredentialScope(scope, input)).toBe(true);
  });

  it.each([
    'http://proxy.example.test/v1',
    'http://localhost.example.test/v1',
    'http://192.168.1.2:4000/v1',
    'http://[::ffff:127.0.0.1]:4000/v1',
  ])('rejects a non-loopback plaintext endpoint %s even without credentials', (baseUrl) => {
    for (const apiKey of [undefined, 'test-key']) {
      const input = { provider: 'litellm' as const, baseUrl, apiKey };
      expect(() => deriveStrictProviderCredentialScope(input)).toThrow(
        'Invalid strict provider credential scope input',
      );
      expect(validateStrictProviderCredentialScope('invalid', input)).toBe(false);
    }
  });

  it('refuses an unsafe persisted endpoint before creating an HTTP transport', () => {
    const snapshot = {
      provider: {
        provider: 'litellm',
        baseUrl: 'http://proxy.example.test/v1',
        credentialScope: 'strict-provider-scope-v1:' + '0'.repeat(64),
      },
    } as unknown as RunSnapshot;

    expect(() => bindStrictHttpTransport(snapshot, 'test-key')).toThrow(
      'Invalid strict HTTP transport settings',
    );
  });
});
