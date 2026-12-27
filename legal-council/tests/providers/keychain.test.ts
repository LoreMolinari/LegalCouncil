/**
 * The KeyStore seam. Most tests inject an in-memory store; the keytar mock only exercises
 * the default store. keytar is CommonJS, so under ESM its functions sit on `default`, which
 * the default store must use. The mock has the same shape, so a store that reads the
 * namespace directly fails.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMemoryStore } from '../helpers/key-stores.js';

const keytarEntries = vi.hoisted(() => new Map<string, string>());
/** When set, every keytar call rejects with it, as a locked or denied keychain does. */
const keytarFailure = vi.hoisted(() => ({ error: undefined as Error | undefined }));

function failIfConfigured(): void {
  if (keytarFailure.error) throw keytarFailure.error;
}

vi.mock('keytar', () => ({
  default: {
    setPassword: async (service: string, account: string, value: string) => {
      failIfConfigured();
      keytarEntries.set(`${service}/${account}`, value);
    },
    getPassword: async (service: string, account: string) => {
      failIfConfigured();
      return keytarEntries.get(`${service}/${account}`) ?? null;
    },
    deletePassword: async (service: string, account: string) => {
      failIfConfigured();
      return keytarEntries.delete(`${service}/${account}`);
    },
  },
}));

const { getKeyStore, keytarKeyStore, setKeyStore, KeychainError } =
  await import('../../src/engine/providers/keychain.js');

beforeEach(() => {
  // keytar is mocked in this file, so the default store may run; every other file is forbidden.
  vi.stubEnv('LC_TEST_FORBID_OS_KEYCHAIN', '');
  keytarEntries.clear();
  keytarFailure.error = undefined;
  setKeyStore(keytarKeyStore);
});

afterEach(() => {
  setKeyStore(keytarKeyStore);
  vi.unstubAllEnvs();
});

describe('test keychain guard', () => {
  it('refuses every default-store call while LC_TEST_FORBID_OS_KEYCHAIN is set', async () => {
    vi.stubEnv('LC_TEST_FORBID_OS_KEYCHAIN', '1');
    keytarEntries.set('legal-council/openai', 'sk-real-user-key');
    await expect(keytarKeyStore.get('openai')).rejects.toThrow('LC_TEST_FORBID_OS_KEYCHAIN');
    await expect(keytarKeyStore.set('openai', 'x')).rejects.toThrow('LC_TEST_FORBID_OS_KEYCHAIN');
    await expect(keytarKeyStore.delete('openai')).rejects.toThrow('LC_TEST_FORBID_OS_KEYCHAIN');
    expect(keytarEntries.get('legal-council/openai')).toBe('sk-real-user-key');
  });
});

describe('KeyStore seam', () => {
  it('uses an injected store in place of the keychain', async () => {
    const entries = new Map<string, string>();
    const injected = createMemoryStore(entries);
    setKeyStore(injected);
    expect(getKeyStore()).toBe(injected);

    await getKeyStore().set('litellm', 'proxy-key-1');
    expect(entries.get('litellm')).toBe('proxy-key-1');
    expect(keytarEntries.size).toBe(0);
  });

  it('reads back and deletes a key through the injected store', async () => {
    setKeyStore(createMemoryStore());
    await getKeyStore().set('openai', 'sk-test-1');
    expect(await getKeyStore().get('openai')).toBe('sk-test-1');
    await getKeyStore().delete('openai');
    expect(await getKeyStore().get('openai')).toBeUndefined();
  });
});

describe('default keytar store', () => {
  it('stores, reads and deletes a key through keytar', async () => {
    await keytarKeyStore.set('litellm', 'proxy-key-1');
    expect(await keytarKeyStore.get('litellm')).toBe('proxy-key-1');
    await keytarKeyStore.delete('litellm');
    expect(await keytarKeyStore.get('litellm')).toBeUndefined();
  });

  it('keeps each provider under the legal-council service and its own account', async () => {
    await keytarKeyStore.set('anthropic', 'sk-ant-test');
    expect(keytarEntries.get('legal-council/anthropic')).toBe('sk-ant-test');
  });

  it('reads an absent key as undefined and ignores deleting one that is not there', async () => {
    expect(await keytarKeyStore.get('mistral')).toBeUndefined();
    await expect(keytarKeyStore.delete('mistral')).resolves.toBeUndefined();
  });
});

describe('default keytar store failures', () => {
  const locked = new Error('User interaction is not allowed.');

  it('reports a keychain that cannot be read as a KeychainError, not as a missing key', async () => {
    keytarFailure.error = locked;
    const failure = await keytarKeyStore.get('openai').catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(KeychainError);
    expect(failure).toMatchObject({
      name: 'KeychainError',
      provider: 'openai',
      cause: locked,
      message: 'Could not read the OS keychain for openai: User interaction is not allowed.',
    });
  });

  it('reports a failed write as a KeychainError that keeps the cause', async () => {
    keytarFailure.error = locked;
    const failure = await keytarKeyStore.set('litellm', 'proxy-key').catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(KeychainError);
    expect(failure).toMatchObject({ provider: 'litellm', cause: locked });
  });

  it('reports a failed delete as a KeychainError', async () => {
    keytarFailure.error = locked;
    const failure = await keytarKeyStore.delete('anthropic').catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(KeychainError);
    expect(failure).toMatchObject({ provider: 'anthropic', cause: locked });
  });
});

describe('default keytar store without keytar', () => {
  afterEach(() => {
    vi.doUnmock('keytar');
    vi.resetModules();
  });

  it('reads no key, deletes nothing, and refuses to store when keytar cannot be loaded', async () => {
    vi.resetModules();
    vi.doMock('keytar', () => {
      throw new Error('native module missing');
    });
    const isolated = await import('../../src/engine/providers/keychain.js');

    expect(await isolated.keytarKeyStore.get('openai')).toBeUndefined();
    await expect(isolated.keytarKeyStore.delete('openai')).resolves.toBeUndefined();
    const failure = await isolated.keytarKeyStore
      .set('openai', 'sk-test')
      .catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(isolated.KeychainError);
    expect(failure).toMatchObject({
      provider: 'openai',
      message: 'Keychain unavailable for openai.',
    });
  });
});
