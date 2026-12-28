/**
 * Provider keys through the local API: write-only, kept in the keychain, never returned.
 * The keychain is replaced by an in-memory map so the tests never touch the real one.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { osKeychainStore, setKeyStore } from '../../src/engine/providers/keychain.js';
import { createLockedStore, createMemoryStore } from '../helpers/key-stores.js';

// The keychain is replaced by an in-memory store, so the tests never touch the real one.
const keychain = new Map<string, string>();
const memoryStore = createMemoryStore(keychain);
// A locked keychain: every call fails the way the default store reports it.
const lockedStore = createLockedStore();

const { openTestDb, closeDb } = await import('../../src/db/index.js');
const { createApiServer } = await import('../../src/api/server.js');
const { loadProviderKeysIntoEnvironment } = await import('../../src/services/credentials.js');

const TOKEN = 'b'.repeat(64);
let base: string;
let server: Awaited<ReturnType<typeof createApiServer>>;
let db: ReturnType<typeof openTestDb>;
const savedLiteLLMKey = process.env.LITELLM_API_KEY;

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const text = await response.text();
  return { status: response.status, text, json: text ? JSON.parse(text) : undefined };
}

const litellmStatus = (json: {
  providers: Array<{ id: string; key_configured: boolean; source: string }>;
}) => json.providers.find((p) => p.id === 'litellm');

beforeAll(async () => {
  setKeyStore(memoryStore);
  delete process.env.LITELLM_API_KEY;
  db = openTestDb();
  server = createApiServer({ db, token: TOKEN, logger: () => {} });
  base = (await server.listen(0, '127.0.0.1')).url;
});

afterAll(async () => {
  setKeyStore(osKeychainStore);
  await server.close();
  closeDb();
  if (savedLiteLLMKey === undefined) delete process.env.LITELLM_API_KEY;
  else process.env.LITELLM_API_KEY = savedLiteLLMKey;
});

describe('provider keys through the API', () => {
  it('stores a key in the keychain and reports presence without returning it', async () => {
    const res = await call('PUT', '/providers/litellm/key', { key: 'sk-proxy-secret-1' });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('sk-proxy-secret-1');
    expect(litellmStatus(res.json)).toMatchObject({ key_configured: true, source: 'keychain' });
    expect(keychain.get('litellm')).toBe('sk-proxy-secret-1');

    const settings = await call('GET', '/settings');
    expect(settings.text).not.toContain('sk-proxy-secret-1');
  });

  it('applies a replaced or removed key to this process without a restart', async () => {
    await loadProviderKeysIntoEnvironment(db, 'litellm');
    expect(process.env.LITELLM_API_KEY).toBe('sk-proxy-secret-1');
    // A key copied from the keychain is still reported as a keychain key.
    expect(litellmStatus((await call('GET', '/settings')).json)?.source).toBe('keychain');

    await call('PUT', '/providers/litellm/key', { key: 'sk-proxy-secret-2' });
    expect(process.env.LITELLM_API_KEY).toBe('sk-proxy-secret-2');

    const removed = await call('DELETE', '/providers/litellm/key');
    expect(removed.status).toBe(200);
    expect(litellmStatus(removed.json)).toMatchObject({ key_configured: false });
    expect(process.env.LITELLM_API_KEY).toBeUndefined();
    expect(keychain.has('litellm')).toBe(false);
  });

  it('validates the key and the provider', async () => {
    expect((await call('PUT', '/providers/openai/key', { key: 'not-an-openai-key' })).status).toBe(
      400,
    );
    expect((await call('PUT', '/providers/litellm/key', { key: '   ' })).status).toBe(400);
    expect((await call('PUT', '/providers/nope/key', { key: 'x' })).status).toBe(404);
    expect((await call('DELETE', '/providers/nope/key')).status).toBe(404);
  });

  it('answers a locked keychain with an actionable precondition error and changes nothing', async () => {
    await call('PUT', '/providers/litellm/key', { key: 'sk-proxy-locked-1' });
    setKeyStore(lockedStore);
    try {
      const stored = await call('PUT', '/providers/openai/key', { key: 'sk-locked-openai' });
      expect(stored.status).toBe(409);
      expect(stored.json.error.code).toBe('precondition_failed');
      expect(stored.json.error.message).toContain('Unlock the keychain');
      expect(stored.text).not.toContain('sk-locked-openai');

      const removed = await call('DELETE', '/providers/litellm/key');
      expect(removed.status).toBe(409);
      expect(removed.json.error.code).toBe('precondition_failed');
      expect(removed.json.error.message).toContain('Unlock the keychain and try again');
    } finally {
      setKeyStore(memoryStore);
    }
    expect(litellmStatus((await call('GET', '/settings')).json)).toMatchObject({
      key_configured: true,
    });
    expect((await call('DELETE', '/providers/litellm/key')).status).toBe(200);
  });

  it('refuses a launch with the keychain message, not a missing-key error, when the keychain is locked for the run provider', async () => {
    await call('PUT', '/providers/litellm/key', { key: 'sk-proxy-locked-2' });
    const proxyUrl = 'http://127.0.0.1:1/v1';
    const model = 'synthetic-model';
    expect(
      (
        await call('PUT', '/settings', {
          default_provider: 'litellm',
          default_model: model,
          litellm_base_url: proxyUrl,
        })
      ).status,
    ).toBe(200);
    setKeyStore(lockedStore);
    try {
      const launched = await call('POST', '/runs/any-run/launch', {
        confirm_cost: true,
        expected_provider: 'litellm',
        expected_model: model,
        expected_base_url: proxyUrl,
      });
      expect(launched.status).toBe(409);
      expect(launched.json.error.code).toBe('precondition_failed');
      expect(launched.json.error.message).toContain('Could not read the OS keychain for litellm');
      expect(launched.json.error.message).toContain(
        'Unlock the keychain, or set LITELLM_API_KEY for this session.',
      );
      expect(process.env.LITELLM_API_KEY).toBeUndefined();
    } finally {
      setKeyStore(memoryStore);
      await call('PUT', '/settings', { default_provider: 'openai' });
    }
    expect((await call('DELETE', '/providers/litellm/key')).status).toBe(200);
  });

  it('does not let a locked keychain entry for another provider block a launch', async () => {
    await call('PUT', '/providers/litellm/key', { key: 'sk-proxy-locked-3' });
    const model = 'gpt-test';
    expect(
      (await call('PUT', '/settings', { default_provider: 'openai', default_model: model })).status,
    ).toBe(200);
    setKeyStore(lockedStore);
    try {
      // The launch gets past key priming and fails on the unknown run instead.
      const launched = await call('POST', '/runs/any-run/launch', {
        confirm_cost: true,
        expected_provider: 'openai',
        expected_model: model,
        expected_base_url: 'https://api.openai.com/v1',
      });
      expect(launched.status).toBe(404);
      expect(launched.json.error.message).not.toContain('keychain');
    } finally {
      setKeyStore(memoryStore);
    }
    expect((await call('DELETE', '/providers/litellm/key')).status).toBe(200);
  });

  it('returns the full settings view after saving settings', async () => {
    const res = await call('PUT', '/settings', { litellm_base_url: 'http://localhost:4000' });
    expect(res.status).toBe(200);
    expect(res.json.config.litellm_base_url).toBe('http://localhost:4000');
    expect(Array.isArray(res.json.providers)).toBe(true);
  });
});
