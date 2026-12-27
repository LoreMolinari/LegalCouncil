import { describe, expect, it } from 'vitest';
import { isLoopbackHost } from '../../src/types/loopback-host.js';
import { validateConfigValue } from '../../src/services/settings.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';

const LOOPBACK = ['localhost', '127.0.0.1', '127.12.0.3', '127.255.255.255', '[::1]', '::1'];
const NOT_LOOPBACK = [
  'localhost.evil.example',
  '127.0.0.1.nip.io',
  '128.0.0.1',
  '10.0.0.5',
  '127.0.0.256',
  '127.0.0',
  '[::2]',
  '0.0.0.0',
  'example.test',
  '',
];

describe('isLoopbackHost', () => {
  it.each(LOOPBACK)('accepts %j', (host) => expect(isLoopbackHost(host)).toBe(true));
  it.each(NOT_LOOPBACK)('refuses %j', (host) => expect(isLoopbackHost(host)).toBe(false));
});

describe('plain-http loopback endpoints agree across settings and strict credential scope', () => {
  const urlHosts = ['localhost', '127.0.0.1', '127.12.0.3', '[::1]'];

  it.each(urlHosts)('both accept http://%s:4000', (host) => {
    const url = `http://${host}:4000`;
    expect(validateConfigValue('litellm_base_url', url)).toBe(url);
    expect(deriveStrictProviderCredentialScope({ provider: 'litellm', baseUrl: url })).toMatch(
      /^strict-provider-scope-v1:/,
    );
  });

  it.each(['10.0.0.5', 'proxy.example', '[::2]'])('both refuse http://%s:4000', (host) => {
    const url = `http://${host}:4000`;
    expect(() => validateConfigValue('litellm_base_url', url)).toThrow(/loopback/);
    expect(() =>
      deriveStrictProviderCredentialScope({ provider: 'litellm', baseUrl: url }),
    ).toThrow('Invalid strict provider credential scope input');
  });
});
