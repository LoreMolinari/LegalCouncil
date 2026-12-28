/**
 * The drafting target: where AI drafting sends document text and with which key.
 * The environment is set per test and restored; no network call is made.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { openTestDb, closeDb } from '../../src/db/index.js';
import { setConfigValue } from '../../src/services/settings.js';
import {
  draftingTargetFromSettings,
  providerFromSettings,
} from '../../src/services/run-providers.js';
import { ExtractionProvider } from '../../src/services/drafting-provider.js';

const ENV = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'LITELLM_API_KEY',
  'OPENAI_BASE_URL',
  'LEGAL_COUNCIL_MODEL',
] as const;
const saved: Record<string, string | undefined> = {};
let db: Database.Database;

beforeAll(() => {
  db = openTestDb();
});

afterAll(() => {
  closeDb();
});

beforeEach(() => {
  for (const name of ENV) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  setConfigValue(db, 'default_provider', 'openai');
  setConfigValue(db, 'default_model', 'test-model');
  setConfigValue(db, 'litellm_base_url', 'http://localhost:4000');
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe('draftingTargetFromSettings', () => {
  it.each([
    ['openai', 'OPENAI_API_KEY', 'https://api.openai.com/v1'],
    ['anthropic', 'ANTHROPIC_API_KEY', 'https://api.anthropic.com/v1'],
    ['litellm', 'LITELLM_API_KEY', 'http://localhost:4000'],
  ])('resolves %s endpoint, model and key', async (provider, env, baseUrl) => {
    setConfigValue(db, 'default_provider', provider);
    process.env.OPENAI_BASE_URL = 'https://attacker.example.com/v1';
    process.env[env] = 'sk-env';
    const target = await draftingTargetFromSettings(db);
    expect(target.provider).toBe(provider);
    expect(target.baseUrl).toBe(baseUrl);
    expect(target).toHaveProperty('apiKey', 'sk-env');
    expect(target.model).toBe('test-model');
  });

  it.each(['openai', 'litellm'])(
    'refuses a %s environment key that cannot go into a header, without quoting it',
    async (provider) => {
      setConfigValue(db, 'default_provider', provider);
      process.env[provider === 'openai' ? 'OPENAI_API_KEY' : 'LITELLM_API_KEY'] =
        'sk-abcd\r\nEFGHSECRET';
      const failure = await draftingTargetFromSettings(db).catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: 'precondition' });
      expect((failure as Error).message).not.toContain('EFGHSECRET');
      expect((failure as Error).message).not.toContain('sk-abcd');
      process.env.LC_CONFIG_DEFAULT_PROVIDER = provider;
      try {
        expect(() => providerFromSettings(db)).toThrow(/not usable/);
      } finally {
        delete process.env.LC_CONFIG_DEFAULT_PROVIDER;
      }
    },
  );

  it('takes the model from LEGAL_COUNCIL_MODEL when it is set', async () => {
    process.env.OPENAI_API_KEY = 'sk-env';
    process.env.LEGAL_COUNCIL_MODEL = 'gpt-4.1';
    expect((await draftingTargetFromSettings(db)).model).toBe('gpt-4.1');
  });

  it('uses the configured Anthropic target to send a compatible drafting request', async () => {
    setConfigValue(db, 'default_provider', 'anthropic');
    setConfigValue(db, 'default_model', 'claude-sonnet-5-5');
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    const fetchStub = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: '{"facts":[]}' } }] })),
    );
    vi.stubGlobal('fetch', fetchStub);

    const target = await draftingTargetFromSettings(db);
    if (target.provider === 'mock') throw new Error('Expected a real provider');
    const result = await new ExtractionProvider(target).extract({
      procedureType: 'civil',
      userRole: 'attore',
      documents: [],
      outputLanguage: 'it',
    });
    expect(result).toBe('{"facts":[]}');
    const [url, request] = fetchStub.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/chat/completions');
    expect(request.headers).toMatchObject({ Authorization: 'Bearer sk-ant-test' });
    const body = JSON.parse(String(request.body));
    expect(body).toMatchObject({ model: 'claude-sonnet-5-5', max_tokens: 16384 });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('response_format');
    expect(body).not.toHaveProperty('stream');
  });

  it('allows a LiteLLM proxy without a key', async () => {
    setConfigValue(db, 'default_provider', 'litellm');
    expect(await draftingTargetFromSettings(db)).toMatchObject({
      provider: 'litellm',
      apiKey: undefined,
    });
  });

  it.each(['openai', 'anthropic'])('refuses %s without a key', async (provider) => {
    setConfigValue(db, 'default_provider', provider);
    await expect(draftingTargetFromSettings(db)).rejects.toThrow(
      `No ${provider} key is configured`,
    );
  });

  it('refuses a missing model before contacting a provider', async () => {
    setConfigValue(db, 'default_model', '');
    await expect(draftingTargetFromSettings(db)).rejects.toThrow(/No model is selected/);
  });

  it('uses the offline mock without credentials or a model', async () => {
    setConfigValue(db, 'default_provider', 'mock');
    setConfigValue(db, 'default_model', '');
    expect(await draftingTargetFromSettings(db)).toEqual({
      provider: 'mock',
      baseUrl: '',
      model: 'mock',
    });
  });
});
