// ============================================================================
// Legal Council — OS Keychain Access
// ============================================================================
// The KeyStore seam for provider API keys. The default store is the OS keychain
// through keytar (service "legal-council", one account per provider family).
// Tests inject an in-memory store with setKeyStore.
//
// Only src/services/credentials.ts calls the store. Nothing else reads or writes
// provider secrets. SQLite keeps a hash and a label, never the key.
// ============================================================================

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
 * refused access. A missing key is not an error. The keychain's own error is the cause.
 */
export class KeychainError extends Error {
  readonly provider: ProviderFamily;

  constructor(provider: ProviderFamily, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'KeychainError';
    this.provider = provider;
  }
}

// ─── Keytar Loader (lazy) ────────────────────────────────────────────────────

let _keytar: typeof import('keytar') | null = null;

/**
 * Set by the test setup and inherited by every process a test spawns, so no test can read, write
 * or delete the user's real keychain entries, the way the test path guard protects the database.
 */
const FORBID_ENV = 'LC_TEST_FORBID_OS_KEYCHAIN';

/** keytar, or null when the native module cannot be loaded (the keychain is then unavailable). */
async function loadKeytar(): Promise<typeof import('keytar') | null> {
  if (process.env[FORBID_ENV]) {
    throw new Error(
      `${FORBID_ENV} is set: tests must inject a KeyStore instead of the OS keychain`,
    );
  }
  if (_keytar) return _keytar;
  try {
    // keytar is CommonJS: under ESM the functions sit on `default`, not on the namespace.
    const mod = (await import('keytar')) as typeof import('keytar') & {
      default?: typeof import('keytar');
    };
    _keytar = mod.default ?? mod;
    return _keytar;
  } catch {
    // Not an error to report: without keytar there is no keychain, which each method handles below.
    return null;
  }
}

function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

// ─── Default Store ───────────────────────────────────────────────────────────

/**
 * The OS keychain. When keytar cannot be loaded, get returns undefined, set throws
 * and delete does nothing. A missing key reads as undefined and deletes as a no-op.
 * Any failure keytar reports (a locked, denied or unreachable keychain) is a KeychainError.
 */
export const keytarKeyStore: KeyStore = {
  async get(provider) {
    const kt = await loadKeytar();
    if (!kt) return undefined;
    try {
      return (await kt.getPassword(KEYCHAIN_SERVICE, provider)) ?? undefined;
    } catch (cause) {
      throw new KeychainError(
        provider,
        `Could not read the OS keychain for ${provider}: ${describeCause(cause)}`,
        { cause },
      );
    }
  },

  async set(provider, key) {
    const kt = await loadKeytar();
    if (!kt) throw new KeychainError(provider, `Keychain unavailable for ${provider}.`);
    try {
      await kt.setPassword(KEYCHAIN_SERVICE, provider, key);
    } catch (cause) {
      throw new KeychainError(
        provider,
        `Could not write to the OS keychain for ${provider}: ${describeCause(cause)}`,
        { cause },
      );
    }
  },

  async delete(provider) {
    const kt = await loadKeytar();
    if (!kt) return;
    try {
      // Resolves to false when there is no entry, which needs no handling.
      await kt.deletePassword(KEYCHAIN_SERVICE, provider);
    } catch (cause) {
      throw new KeychainError(
        provider,
        `Could not delete from the OS keychain for ${provider}: ${describeCause(cause)}`,
        { cause },
      );
    }
  },
};

let activeStore: KeyStore = keytarKeyStore;

/** The store credentials.ts reads and writes. */
export function getKeyStore(): KeyStore {
  return activeStore;
}

/** Replace the store. Tests pass an in-memory store; pass keytarKeyStore to restore the default. */
export function setKeyStore(store: KeyStore): void {
  activeStore = store;
}
