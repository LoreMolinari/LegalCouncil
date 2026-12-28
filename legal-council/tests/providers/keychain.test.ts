/**
 * The KeyStore seam. Most tests inject an in-memory store; the @napi-rs/keyring mock only
 * exercises the default store. The mock has the shape of the real module: an entry per service
 * and account, null for a missing password, false for a missing delete, and errors with a code.
 */

import { inspect } from 'node:util';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMemoryStore } from '../helpers/key-stores.js';

const osEntries = vi.hoisted(() => new Map<string, string>());
/** `call` makes every call reject, as a locked keychain does; `open` makes the constructor throw. */
const osFailure = vi.hoisted(() => ({
  call: undefined as Error | undefined,
  open: undefined as Error | undefined,
}));
const openedWith = vi.hoisted(() => [] as unknown[]);

vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    private readonly id: string;

    constructor(service: string, account: string, options?: unknown) {
      if (osFailure.open) throw osFailure.open;
      openedWith.push(options);
      this.id = `${service}/${account}`;
    }

    async setPassword(value: string): Promise<void> {
      if (osFailure.call) throw osFailure.call;
      osEntries.set(this.id, value);
    }

    async getPassword(): Promise<string | null> {
      if (osFailure.call) throw osFailure.call;
      return osEntries.get(this.id) ?? null;
    }

    async deletePassword(): Promise<boolean> {
      if (osFailure.call) throw osFailure.call;
      return osEntries.delete(this.id);
    }
  },
}));

const { getKeyStore, osKeychainStore, setKeyStore, KeychainError } =
  await import('../../src/engine/providers/keychain.js');

beforeEach(() => {
  // The native module is mocked in this file, so the default store may run; every other file is forbidden.
  vi.stubEnv('LC_TEST_FORBID_OS_KEYCHAIN', '');
  osEntries.clear();
  osFailure.call = undefined;
  osFailure.open = undefined;
  openedWith.length = 0;
  setKeyStore(osKeychainStore);
});

afterEach(() => {
  setKeyStore(osKeychainStore);
  vi.unstubAllEnvs();
});

describe('test keychain guard', () => {
  it('refuses every default-store call while LC_TEST_FORBID_OS_KEYCHAIN is set', async () => {
    vi.stubEnv('LC_TEST_FORBID_OS_KEYCHAIN', '1');
    osEntries.set('legal-council/openai', 'sk-real-user-key');
    await expect(osKeychainStore.get('openai')).rejects.toThrow('LC_TEST_FORBID_OS_KEYCHAIN');
    await expect(osKeychainStore.set('openai', 'x')).rejects.toThrow('LC_TEST_FORBID_OS_KEYCHAIN');
    await expect(osKeychainStore.delete('openai')).rejects.toThrow('LC_TEST_FORBID_OS_KEYCHAIN');
    expect(osEntries.get('legal-council/openai')).toBe('sk-real-user-key');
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
    expect(osEntries.size).toBe(0);
  });

  it('reads back and deletes a key through the injected store', async () => {
    setKeyStore(createMemoryStore());
    await getKeyStore().set('openai', 'sk-test-1');
    expect(await getKeyStore().get('openai')).toBe('sk-test-1');
    await getKeyStore().delete('openai');
    expect(await getKeyStore().get('openai')).toBeUndefined();
  });
});

describe('default store', () => {
  it('stores, reads and deletes a key through the OS keychain', async () => {
    await osKeychainStore.set('litellm', 'proxy-key-1');
    expect(await osKeychainStore.get('litellm')).toBe('proxy-key-1');
    await osKeychainStore.delete('litellm');
    expect(await osKeychainStore.get('litellm')).toBeUndefined();
  });

  it('keeps each provider under the legal-council service and its own account', async () => {
    await osKeychainStore.set('anthropic', 'sk-ant-test');
    expect(osEntries.get('legal-council/anthropic')).toBe('sk-ant-test');
  });

  it('requires the Secret Service on Linux, not the kernel keyring that a restart empties', async () => {
    await osKeychainStore.get('openai');
    expect(openedWith).toEqual([{ linux: { store: 'secret-service' } }]);
  });

  it('reads an empty entry as no key', async () => {
    osEntries.set('legal-council/openai', '');
    expect(await osKeychainStore.get('openai')).toBeUndefined();
  });

  it('reads an absent key as undefined and ignores deleting one that is not there', async () => {
    expect(await osKeychainStore.get('mistral')).toBeUndefined();
    await expect(osKeychainStore.delete('mistral')).resolves.toBeUndefined();
  });
});

describe('default store failures', () => {
  const locked = new Error('User interaction is not allowed.');

  it('reports a keychain that cannot be read as a KeychainError, not as a missing key', async () => {
    osFailure.call = locked;
    const failure = await osKeychainStore.get('openai').catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(KeychainError);
    expect(failure).toMatchObject({
      name: 'KeychainError',
      provider: 'openai',
      cause: locked,
      message: 'Could not read the OS keychain for openai: User interaction is not allowed.',
    });
  });

  it('reports a failed write as a KeychainError that keeps the cause', async () => {
    osFailure.call = locked;
    const failure = await osKeychainStore.set('litellm', 'proxy-key').catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(KeychainError);
    expect(failure).toMatchObject({ provider: 'litellm', cause: locked });
  });

  it('leaves no key in the error or its causes, and keeps the error code', async () => {
    const quote = 'rejected plain-proxy-key-1 and sk-proj-SecretTail12345';
    osFailure.call = Object.assign(new Error(quote, { cause: new Error(quote) }), {
      code: 'PlatformFailure',
    });
    const failure = await osKeychainStore
      .set('litellm', 'plain-proxy-key-1')
      .catch((err: unknown) => err);
    const shown = inspect(failure, { depth: null, showHidden: true });
    expect(shown).not.toContain('plain-proxy-key-1');
    expect(shown).not.toContain('SecretTail');
    expect(failure).toMatchObject({ cause: { code: 'PlatformFailure' } });

    const read = await osKeychainStore.get('openai').catch((err: unknown) => err);
    expect(inspect(read, { depth: null, showHidden: true })).not.toContain('SecretTail');
  });

  it('reports a keychain that cannot be opened as a KeychainError', async () => {
    osFailure.open = new Error('no Secret Service');
    for (const call of [
      osKeychainStore.get('openai'),
      osKeychainStore.set('openai', 'sk-test'),
      osKeychainStore.delete('openai'),
    ])
      await expect(call).rejects.toBeInstanceOf(KeychainError);
  });

  it('reports a failed delete as a KeychainError', async () => {
    osFailure.call = locked;
    const failure = await osKeychainStore.delete('anthropic').catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(KeychainError);
    expect(failure).toMatchObject({ provider: 'anthropic', cause: locked });
  });
});

describe('default store without its native module', () => {
  afterEach(() => {
    vi.doUnmock('@napi-rs/keyring');
    vi.resetModules();
  });

  it('reports the failure on every call, not a missing or deleted key', async () => {
    vi.resetModules();
    vi.doMock('@napi-rs/keyring', () => {
      throw new Error('native module missing');
    });
    const { osKeychainStore: store, KeychainError: Failure } =
      await import('../../src/engine/providers/keychain.js');
    for (const call of [
      store.get('openai'),
      store.set('openai', 'sk-test'),
      store.delete('openai'),
    ]) {
      const failure = await call.catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(Failure);
      expect(failure).toMatchObject({ provider: 'openai' });
      expect(String(failure)).toContain('Could not load the library of the OS keychain for openai');
    }
  });
});
