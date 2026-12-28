import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb, openTestDb } from '../../src/db/index.js';
import {
  localhostProxySuggestion,
  localhostProxyWarning,
} from '../../src/services/localhost-proxy.js';
import { setConfigValue, settingsView } from '../../src/services/settings.js';

afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
});

describe('localhost proxy addresses', () => {
  it.each([
    ['http://localhost:4000', 'http://127.0.0.1:4000'],
    ['http://LocalHost:4000/litellm/v1', 'http://127.0.0.1:4000/litellm/v1'],
    ['http://localhost.:4000/', 'http://127.0.0.1:4000/'],
    ['http://localhost', 'http://127.0.0.1'],
    [' http://proxy.localhost:4000/v1 ', 'http://127.0.0.1:4000/v1'],
    ['https://proxy.localhost.:4443/v1', 'https://127.0.0.1:4443/v1'],
  ])('warns about %j and suggests %s', (url, suggestion) => {
    expect(localhostProxySuggestion(url)).toBe(suggestion);
    expect(localhostProxyWarning(url)).toContain(`Use ${suggestion} instead`);
  });

  it.each([
    '',
    'not a url',
    'http://127.0.0.1:4000',
    'http://[::1]:4000',
    'https://localhost.example/v1',
    'https://notlocalhost:4000',
    'https://proxy.example/localhost',
  ])('says nothing about %j', (url) => {
    expect(localhostProxySuggestion(url)).toBeUndefined();
    expect(localhostProxyWarning(url)).toBeUndefined();
  });

  it('does not repeat credentials of an address stored by an earlier version', () => {
    expect(localhostProxyWarning('http://user:secret@localhost:4000')).not.toMatch(/user|secret/);
  });

  it('reports the suggestion in the settings view, also for an environment override', () => {
    vi.stubEnv('LC_CONFIG_LITELLM_BASE_URL', undefined);
    const db = openTestDb();
    expect(settingsView(db).litellm_base_url_suggestion).toBeNull();
    setConfigValue(db, 'litellm_base_url', 'http://localhost:4000/v1');
    expect(settingsView(db).litellm_base_url_suggestion).toBe('http://127.0.0.1:4000/v1');
    setConfigValue(db, 'litellm_base_url', 'http://127.0.0.1:4000');
    expect(settingsView(db).litellm_base_url_suggestion).toBeNull();
    vi.stubEnv('LC_CONFIG_LITELLM_BASE_URL', 'http://localhost:5000');
    expect(settingsView(db).litellm_base_url_suggestion).toBe('http://127.0.0.1:5000');
  });
});
