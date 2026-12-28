/**
 * Provider key handling in the credentials service: format checks, the hash kept in
 * SQLite, presence checks, and copying keys into the environment. The keychain is an
 * in-memory store; the real one is never touched.
 */

import { inspect } from 'node:util';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { openTestDb, closeDb } from '../../src/db/index.js';
import { getApiKeyByProvider } from '../../src/db/api_keys.js';
import {
  setKeyStore,
  osKeychainStore,
  KeychainError,
} from '../../src/engine/providers/keychain.js';
import {
  hasStoredKey,
  hashKey,
  loadProviderKeysIntoEnvironment,
  providerWorkerEnvironment,
  removeProviderKey,
  storeProviderKey,
  validateKeyFormat,
} from '../../src/services/credentials.js';
import { ServiceError } from '../../src/services/errors.js';
import { createLockedStore, createMemoryStore } from '../helpers/key-stores.js';

/** Records every keychain read so the tests can assert when the keychain was consulted. */
class RecordingMap extends Map<string, string> {
  readonly reads: string[] = [];
  override get(provider: string): string | undefined {
    this.reads.push(provider);
    return super.get(provider);
  }
}

const entries = new RecordingMap();
const reads = entries.reads;
const memoryStore = createMemoryStore(entries);
const lockedStore = createLockedStore();

describe('Keychain validation', () => {
  it('validates Anthropic key format', () => {
    expect(validateKeyFormat('anthropic', 'sk-ant-test-key')).toBeNull();
    expect(validateKeyFormat('anthropic', 'bad-key')).not.toBeNull();
  });

  it('validates OpenAI key format', () => {
    expect(validateKeyFormat('openai', 'sk-proj-test')).toBeNull();
    expect(validateKeyFormat('openai', 'bad-key')).not.toBeNull();
  });

  it('validates Gemini key format', () => {
    expect(validateKeyFormat('gemini', 'AIzaSy-test')).toBeNull();
    expect(validateKeyFormat('gemini', 'bad-key')).not.toBeNull();
  });

  it('validates Mistral key format', () => {
    expect(validateKeyFormat('mistral', 'sk.ml-test')).toBeNull();
    expect(validateKeyFormat('mistral', 'bad-key')).not.toBeNull();
  });

  it('Ollama accepts empty key', () => {
    const result = validateKeyFormat('ollama', '');
    expect(result).toBeNull();
  });

  it('hashes keys consistently', () => {
    const key = 'sk-ant-test-123';
    const hash1 = hashKey(key);
    const hash2 = hashKey(key);
    expect(hash1).toBe(hash2);
    expect(hash1).not.toBe(key);
    expect(hash1.length).toBe(64);
  });
});

describe('Key handling', () => {
  let db: ReturnType<typeof openTestDb>;
  const savedLiteLLMKey = process.env.LITELLM_API_KEY;

  beforeAll(() => {
    db = openTestDb();
    setKeyStore(memoryStore);
  });

  afterEach(() => {
    setKeyStore(memoryStore);
    entries.clear();
    reads.length = 0;
    delete process.env.LITELLM_API_KEY;
    vi.restoreAllMocks();
  });

  afterAll(() => {
    setKeyStore(osKeychainStore);
    closeDb();
    if (savedLiteLLMKey === undefined) delete process.env.LITELLM_API_KEY;
    else process.env.LITELLM_API_KEY = savedLiteLLMKey;
  });

  it.each([
    ['a line break', 'sk-abcd\r\nEFGHSECRET'],
    ['a space', 'sk-abcd EFGHSECRET'],
    ['a non-ASCII character', 'sk-abcd\u00e9EFGHSECRET'],
    ['more than 1024 characters', `sk-${'EFGHSECRET'.repeat(120)}`],
  ])('refuses a key with %s before the keychain write, without quoting it', async (_, key) => {
    const set = vi.spyOn(memoryStore, 'set');
    const failure = await storeProviderKey(db, 'openai', key).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ServiceError);
    expect((failure as ServiceError).code).toBe('validation');
    expect((failure as Error).message).not.toContain('EFGHSECRET');
    expect(set).not.toHaveBeenCalled();
    expect(getApiKeyByProvider(db, 'openai')).toBeUndefined();
  });

  it('refuses a label longer than 200 characters', async () => {
    const set = vi.spyOn(memoryStore, 'set');
    await expect(
      storeProviderKey(db, 'litellm', 'sk-proxy-label', 'x'.repeat(201)),
    ).rejects.toMatchObject({ code: 'validation' });
    expect(set).not.toHaveBeenCalled();
  });

  it('reports whether the keychain holds a key, without returning it', async () => {
    expect(await hasStoredKey('litellm')).toBe(false);
    await storeProviderKey(db, 'litellm', 'sk-proxy-presence');
    expect(await hasStoredKey('litellm')).toBe(true);
  });

  it('copies keychain keys into the environment once, and a second call changes nothing', async () => {
    await storeProviderKey(db, 'litellm', 'sk-proxy-idempotent');
    delete process.env.LITELLM_API_KEY;
    reads.length = 0;

    await loadProviderKeysIntoEnvironment(db, 'litellm');
    await loadProviderKeysIntoEnvironment(db, 'litellm');

    expect(process.env.LITELLM_API_KEY).toBe('sk-proxy-idempotent');
    expect(reads.filter((p) => p === 'litellm')).toHaveLength(1);
  });

  it('leaves a key the user set in the environment alone', async () => {
    await storeProviderKey(db, 'litellm', 'sk-proxy-keychain');
    process.env.LITELLM_API_KEY = 'sk-proxy-user';
    await loadProviderKeysIntoEnvironment(db, 'litellm');
    expect(process.env.LITELLM_API_KEY).toBe('sk-proxy-user');
    expect(reads).not.toContain('litellm');
  });

  it('rejects an unknown provider when checking for a stored key', async () => {
    await expect(hasStoredKey('nope')).rejects.toMatchObject({ code: 'validation' });
  });

  it('reports a keychain that cannot be read as an actionable error, not as a missing key', async () => {
    setKeyStore(lockedStore);
    const failure = await hasStoredKey('openai').catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(ServiceError);
    expect(failure).toMatchObject({ code: 'precondition' });
    expect((failure as ServiceError).message).toContain(
      'Could not read the OS keychain for openai',
    );
    expect((failure as ServiceError).message).toContain(
      'Unlock the keychain, or set OPENAI_API_KEY for this session.',
    );
    expect((failure as ServiceError).cause).toBeInstanceOf(KeychainError);
  });

  it('redacts a key that a keychain error quotes', async () => {
    setKeyStore({
      ...lockedStore,
      get: async () => {
        throw new KeychainError('openai', 'rejected sk-proj-SecretTail12345');
      },
    });
    const failure = await hasStoredKey('openai').catch((err: unknown) => String(err));
    expect(failure).toContain('rejected [redacted]');
    expect(failure).not.toContain('SecretTail');
  });

  it('leaves no key in the cause of a failed write', async () => {
    const key = 'plain-proxy-key-1';
    setKeyStore({
      ...lockedStore,
      set: async () => {
        throw new KeychainError('litellm', `rejected ${key}`, { cause: new Error(`bad ${key}`) });
      },
    });
    const failure = await storeProviderKey(db, 'litellm', key).catch((err: unknown) => err);
    expect(inspect(failure, { depth: null, showHidden: true })).not.toContain(key);
    expect((failure as ServiceError).message).toContain('rejected [redacted]');
    expect((failure as ServiceError).cause).toBeInstanceOf(KeychainError);
    expect((failure as ServiceError).cause).toMatchObject({
      provider: 'litellm',
      cause: { message: 'bad [redacted]' },
    });
  });

  it('leaves no key in the cause of a failed read', async () => {
    setKeyStore({
      ...lockedStore,
      get: async () => {
        throw new KeychainError('openai', 'rejected sk-proj-SecretTail12345');
      },
    });
    const failure = await hasStoredKey('openai').catch((err: unknown) => err);
    expect(inspect(failure, { depth: null, showHidden: true })).not.toContain('SecretTail');
  });

  it('refuses to record a key the keychain could not store, and keeps the cause', async () => {
    setKeyStore(lockedStore);
    const failure = await storeProviderKey(db, 'anthropic', 'sk-ant-locked').catch(
      (err: unknown) => err,
    );
    expect(failure).toMatchObject({ code: 'precondition' });
    expect((failure as ServiceError).message).toContain(
      'Unlock the keychain and try again, or set ANTHROPIC_API_KEY instead.',
    );
    expect((failure as ServiceError).cause).toBeInstanceOf(KeychainError);
    expect(getApiKeyByProvider(db, 'anthropic')).toBeUndefined();
  });

  it('keeps the key record when the keychain cannot delete the key', async () => {
    await storeProviderKey(db, 'litellm', 'sk-proxy-kept');
    setKeyStore(lockedStore);
    const failure = await removeProviderKey(db, 'litellm').catch((err: unknown) => err);
    expect(failure).toMatchObject({ code: 'precondition' });
    expect((failure as ServiceError).message).toContain('Unlock the keychain and try again.');
    expect((failure as ServiceError).cause).toBeInstanceOf(KeychainError);
    expect(getApiKeyByProvider(db, 'litellm')).toBeDefined();

    setKeyStore(memoryStore);
    expect(await removeProviderKey(db, 'litellm')).toBe(true);
    expect(entries.has('litellm')).toBe(false);
  });

  it('reports an unknown provider as having no key to remove', async () => {
    expect(await removeProviderKey(db, 'nope')).toBe(false);
  });

  it('refuses with an actionable precondition error when the keychain cannot be read while priming keys', async () => {
    await storeProviderKey(db, 'litellm', 'sk-proxy-unreadable');
    setKeyStore(lockedStore);

    const failure = await loadProviderKeysIntoEnvironment(db, 'litellm').catch(
      (err: unknown) => err,
    );

    expect(failure).toBeInstanceOf(ServiceError);
    expect(failure).toMatchObject({ code: 'precondition' });
    expect((failure as ServiceError).message).toContain(
      'Could not read the OS keychain for litellm',
    );
    expect((failure as ServiceError).message).toContain(
      'Unlock the keychain, or set LITELLM_API_KEY for this session.',
    );
    expect((failure as ServiceError).cause).toBeInstanceOf(KeychainError);
    expect(process.env.LITELLM_API_KEY).toBeUndefined();
    setKeyStore(memoryStore);
    await removeProviderKey(db, 'litellm');
  });

  it('says how to enter a recorded key again when the keychain no longer holds it', async () => {
    await storeProviderKey(db, 'litellm', 'sk-proxy-lost');
    entries.clear();
    const failure = await loadProviderKeysIntoEnvironment(db, 'litellm').catch(
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(ServiceError);
    expect(failure).toMatchObject({ code: 'precondition' });
    const { message } = failure as ServiceError;
    expect(message).toContain('litellm key is not in the OS keychain');
    expect(message).toContain('lc keys set litellm');
    expect(message).toContain('LITELLM_API_KEY');
    expect(process.env.LITELLM_API_KEY).toBeUndefined();

    // Another provider's lost key does not matter to the caller, and removing the record clears it.
    await expect(loadProviderKeysIntoEnvironment(db, 'openai')).resolves.toBeUndefined();
    expect(await removeProviderKey(db, 'litellm')).toBe(true);
    await expect(loadProviderKeysIntoEnvironment(db, 'litellm')).resolves.toBeUndefined();
  });

  it('warns and skips a provider the caller does not need when its keychain entry cannot be read', async () => {
    await storeProviderKey(db, 'litellm', 'sk-proxy-not-needed');
    delete process.env.LITELLM_API_KEY;
    setKeyStore(lockedStore);
    const logs: string[] = [];
    try {
      await expect(
        loadProviderKeysIntoEnvironment(db, 'openai', (msg) => logs.push(msg)),
      ).resolves.toBeUndefined();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('Could not read the OS keychain for litellm');
      expect(process.env.LITELLM_API_KEY).toBeUndefined();
    } finally {
      setKeyStore(memoryStore);
    }
    await removeProviderKey(db, 'litellm');
  });
});

describe('Worker environment', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('gives a worker the key of its own provider and no other', () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-other');
    vi.stubEnv('LITELLM_API_KEY', 'sk-proxy-other');

    const openai = providerWorkerEnvironment('openai');
    expect(openai.OPENAI_API_KEY).toBe('sk-openai');
    expect(openai).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(openai).not.toHaveProperty('LITELLM_API_KEY');
    expect(openai.PATH).toBe(process.env.PATH);

    const mock = providerWorkerEnvironment('mock');
    for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'LITELLM_API_KEY'])
      expect(mock).not.toHaveProperty(name);
    expect(process.env.ANTHROPIC_API_KEY).toBe('sk-ant-other');
  });
});
