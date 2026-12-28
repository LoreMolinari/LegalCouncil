import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, openTestDb } from '../../src/db/index.js';
import {
  CONFIG_KEYS,
  readConfig,
  settingsView,
  validateConfigValue,
} from '../../src/services/settings.js';
import { createApiServer } from '../../src/api/server.js';

describe('litellm_base_url validation', () => {
  it.each([
    'http://localhost:4000',
    'http://127.0.0.1:4000/v1',
    'http://127.12.0.3:4000',
    'http://[::1]:4000',
    'https://proxy.example/v1',
    'https://10.0.0.5:4000',
    '',
  ])('accepts %j', (url) => {
    expect(validateConfigValue('litellm_base_url', url)).toBe(url);
  });

  it.each([
    'http://proxy.example:4000',
    'http://10.0.0.5:4000',
    'http://192.168.1.2/v1',
    'http://localhost.evil.example',
    'http://127.0.0.1.nip.io',
    'http://[::2]:4000',
  ])('refuses plain http to the non-loopback host %j', (url) => {
    expect(() => validateConfigValue('litellm_base_url', url)).toThrow(
      /only allowed for a loopback/,
    );
  });

  it('still refuses other schemes and embedded credentials', () => {
    expect(() => validateConfigValue('litellm_base_url', 'ftp://proxy')).toThrow(/http or https/);
    expect(() => validateConfigValue('litellm_base_url', 'https://u:p@proxy.example')).toThrow(
      /credentials/,
    );
  });
});

describe('PUT /settings with an unparseable litellm_base_url', () => {
  afterEach(() => closeDb());

  it('answers 400 without echoing the value or the credential in it', async () => {
    const token = 'test-token';
    const server = createApiServer({ db: openTestDb(), token, logger: () => {} });
    const base = (await server.listen(0)).url;
    try {
      const response = await fetch(`${base}/api/v1/settings`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ litellm_base_url: 'http://user:sk-secret@ 127.0.0.1' }),
      });
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).toMatch(/Invalid litellm_base_url/);
      expect(text).not.toContain('sk-secret');
      expect(text).not.toContain('user:');
    } finally {
      await server.close();
    }
  });
});

describe('LC_CONFIG_LITELLM_BASE_URL environment override', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openTestDb();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    closeDb();
  });

  it('refuses plain http to a non-loopback host', () => {
    vi.stubEnv('LC_CONFIG_LITELLM_BASE_URL', 'http://10.0.0.5:4000');
    expect(() => readConfig(db)).toThrow(/LC_CONFIG_LITELLM_BASE_URL.*only allowed for a loopback/);
    expect(() => settingsView(db)).toThrow(/LC_CONFIG_LITELLM_BASE_URL/);
  });

  it.each(['https://user:s3cret-pw@proxy.example', 'http://user:s3cret-pw@10.0.0.5:4000'])(
    'refuses embedded credentials without echoing them: %s',
    (url) => {
      vi.stubEnv('LC_CONFIG_LITELLM_BASE_URL', url);
      let message = '';
      try {
        settingsView(db);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/LC_CONFIG_LITELLM_BASE_URL.*credentials/);
      expect(message).not.toContain('s3cret-pw');
      expect(message).not.toContain('user:');
    },
  );

  it('uses a valid override, trimmed', () => {
    vi.stubEnv('LC_CONFIG_LITELLM_BASE_URL', '  https://proxy.example/v1  ');
    expect(readConfig(db).litellm_base_url).toEqual({
      value: 'https://proxy.example/v1',
      source: 'environment',
    });
  });

  it('keeps the mock provider override that demo and end-to-end runs use', () => {
    vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'mock');
    expect(readConfig(db).default_provider).toEqual({ value: 'mock', source: 'environment' });
  });
});

describe('litellm_base_url characters that change the request target', () => {
  it.each([
    'http://127.0.0.1:4000/admin/x#',
    'http://127.0.0.1:4000/admin/x?',
    'http://127.0.0.1:4000/admin/x?a=1',
    'http://127.0.0.1:4000\\admin\\x',
    'http://127.0.0.1:4000/v\t1',
    'http://127.0.0.1:4000/v\u00001',
    'http://127.0.0.1:4000/v\n1',
    `https://proxy.example/${'a'.repeat(2048)}`,
  ])('refuses case %#', (url) => {
    expect(() => validateConfigValue('litellm_base_url', url)).toThrow(/Invalid litellm_base_url/);
  });

  it('keeps a proxy path prefix valid', () => {
    expect(validateConfigValue('litellm_base_url', 'http://127.0.0.1:4000/litellm/v1')).toBe(
      'http://127.0.0.1:4000/litellm/v1',
    );
  });
});

describe('the drafting model in the settings view', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openTestDb();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    closeDb();
  });

  it('shows LEGAL_COUNCIL_MODEL over default_model, and mock for the mock provider', () => {
    vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'openai');
    vi.stubEnv('LC_CONFIG_DEFAULT_MODEL', 'run-model');
    expect(settingsView(db).drafting_model).toBe('run-model');
    vi.stubEnv('LEGAL_COUNCIL_MODEL', 'draft-model');
    expect(settingsView(db).drafting_model).toBe('draft-model');
    vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'mock');
    expect(settingsView(db).drafting_model).toBe('mock');
  });
});

describe('the recommended LiteLLM address', () => {
  it('suggests 127.0.0.1 rather than localhost, in the description and in errors', () => {
    const entry = CONFIG_KEYS.find((e) => e.key === 'litellm_base_url');
    expect(entry?.description).toContain('http://127.0.0.1:4000');
    expect(entry?.description).not.toContain('http://localhost');
    expect(() => validateConfigValue('litellm_base_url', 'ftp://proxy')).toThrow(
      /e\.g\. http:\/\/127\.0\.0\.1:4000/,
    );
  });
});
