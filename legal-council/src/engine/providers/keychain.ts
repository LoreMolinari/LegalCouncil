// ============================================================================
// Legal Council — OS Keychain Access
// ============================================================================
// The KeyStore seam for provider API keys. The default store is the OS keychain
// through @napi-rs/keyring (service "legal-council", one account per provider family).
// Tests inject an in-memory store with setKeyStore.
//
// Only src/services/credentials.ts calls the store. Nothing else reads or writes
// provider secrets. SQLite keeps a hash and a label, never the key.
// ============================================================================

import type { AsyncEntry } from '@napi-rs/keyring';
import { redactError } from '../../core/redact.js';
import type { ProviderFamily } from './types.js';

// ─── Constants ───────────────────────────────────────────────────────────────

const KEYCHAIN_SERVICE = 'legal-council';

// ─── Types ───────────────────────────────────────────────────────────────────

/** Read, write and delete one provider's key. */
export interface KeyStore {
  /** The stored key, or undefined when none is stored. Throws KeychainError when the keychain fails. */
  get(provider: ProviderFamily): Promise<string | undefined>;
  /** Throws KeychainError when the key could not be stored. */
  set(provider: ProviderFamily, key: string): Promise<void>;
  /** Deleting a key that is not there does nothing. Throws KeychainError when the keychain fails. */
  delete(provider: ProviderFamily): Promise<void>;
}

/**
 * The OS keychain could not be used for a provider: it is unavailable, locked, or
 * refused access. A missing key is not an error. The cause is the keychain's own error, without keys.
 */
export class KeychainError extends Error {
  readonly provider: ProviderFamily;

  constructor(provider: ProviderFamily, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'KeychainError';
    this.provider = provider;
  }
}

// ─── Native Module (lazy) ────────────────────────────────────────────────────

/**
 * Set by the test setup and inherited by every process a test spawns, so no test can read, write
 * or delete the user's real keychain entries, the way the test path guard protects the database.
 */
const FORBID_ENV = 'LC_TEST_FORBID_OS_KEYCHAIN';

/**
 * The library's async entry class, whose calls run off the main thread: an unlock prompt does not
 * block the server. Null when the native module cannot be loaded (the keychain is then unavailable).
 */
async function loadEntryClass(): Promise<typeof AsyncEntry | null> {
  if (process.env[FORBID_ENV]) {
    throw new Error(
      `${FORBID_ENV} is set: tests must inject a KeyStore instead of the OS keychain`,
    );
  }
  try {
    return (await import('@napi-rs/keyring')).AsyncEntry;
  } catch {
    // Not an error to report: without the module there is no keychain, which each method handles below.
    return null;
  }
}

/**
 * One provider's entry. On Linux the library would fall back to the kernel keyring, which loses its
 * keys at a restart, so the Secret Service is required and opening the entry throws without it.
 */
function openEntry(Entry: typeof AsyncEntry, provider: ProviderFamily): AsyncEntry {
  return new Entry(KEYCHAIN_SERVICE, provider, { linux: { store: 'secret-service' } });
}

/** What the keychain reported, without `key` or anything shaped like a key in it or its causes. */
function keychainError(
  action: string,
  provider: ProviderFamily,
  error: unknown,
  key?: string,
): KeychainError {
  const cause = redactError(error, key);
  return new KeychainError(
    provider,
    `Could not ${action} the OS keychain for ${provider}: ${cause.message}`,
    { cause },
  );
}

// ─── Default Store ───────────────────────────────────────────────────────────

/**
 * The OS keychain. When its native module cannot be loaded, get returns undefined, set throws
 * and delete does nothing. A missing key reads as undefined and deletes as a no-op.
 * Any failure the keychain reports (it is locked, denied or unreachable) is a KeychainError.
 */
export const osKeychainStore: KeyStore = {
  async get(provider) {
    const Entry = await loadEntryClass();
    if (!Entry) return undefined;
    try {
      return (await openEntry(Entry, provider).getPassword()) ?? undefined;
    } catch (error) {
      throw keychainError('read', provider, error);
    }
  },

  async set(provider, key) {
    const Entry = await loadEntryClass();
    if (!Entry) throw new KeychainError(provider, `Keychain unavailable for ${provider}.`);
    try {
      await openEntry(Entry, provider).setPassword(key);
    } catch (error) {
      throw keychainError('write to', provider, error, key);
    }
  },

  async delete(provider) {
    const Entry = await loadEntryClass();
    if (!Entry) return;
    try {
      // Resolves to false when there is no entry, which needs no handling.
      await openEntry(Entry, provider).deletePassword();
    } catch (error) {
      throw keychainError('delete from', provider, error);
    }
  },
};

let activeStore: KeyStore = osKeychainStore;

/** The store credentials.ts reads and writes. */
export function getKeyStore(): KeyStore {
  return activeStore;
}

/** Replace the store. Tests pass an in-memory store; pass osKeychainStore to restore the default. */
export function setKeyStore(store: KeyStore): void {
  activeStore = store;
}
