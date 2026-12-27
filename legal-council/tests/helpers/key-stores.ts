/**
 * Shared keychain fixtures for the `setKeyStore` seam in
 * `src/engine/providers/keychain.ts`. Tests inject these in place of the real
 * keychain, so no suite ever touches the user's OS keychain.
 */

import { KeychainError, type KeyStore } from '../../src/engine/providers/keychain.js';

/** An in-memory keychain backed by `map` (a fresh one when none is given), so tests can assert on its entries. */
export function createMemoryStore(map: Map<string, string> = new Map()): KeyStore {
  return {
    get: async (provider) => map.get(provider),
    set: async (provider, key) => {
      map.set(provider, key);
    },
    delete: async (provider) => {
      map.delete(provider);
    },
  };
}

/** A keychain that is locked: every call fails the way the default store reports it. */
export function createLockedStore(): KeyStore {
  return {
    get: async (provider) => {
      throw new KeychainError(provider, `Could not read the OS keychain for ${provider}: locked`);
    },
    set: async (provider) => {
      throw new KeychainError(
        provider,
        `Could not write to the OS keychain for ${provider}: locked`,
      );
    },
    delete: async (provider) => {
      throw new KeychainError(
        provider,
        `Could not delete from the OS keychain for ${provider}: locked`,
      );
    },
  };
}
