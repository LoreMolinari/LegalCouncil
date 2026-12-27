/**
 * Preloaded (node --import) into contract-test CLI subprocesses so `keys set/list/remove`
 * never touch the real OS keychain. The store is backed by a JSON file under the test's
 * temporary HOME, so separate CLI invocations see each other's keys.
 *
 * LC_CONTRACT_KEYCHAIN_FILE points at that file. Without it, the store refuses every
 * operation: an accidental CLI run without the environment fails loudly instead of
 * writing to the user's keychain.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { setKeyStore } from '../../dist/engine/providers/keychain.js';

const file = process.env.LC_CONTRACT_KEYCHAIN_FILE;

function unavailable() {
  throw new Error(
    'The contract-test keychain was used without LC_CONTRACT_KEYCHAIN_FILE; refusing to touch the real OS keychain.',
  );
}

function read() {
  try {
    return new Map(Object.entries(JSON.parse(readFileSync(file, 'utf8'))));
  } catch {
    return new Map();
  }
}

function write(entries) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(Object.fromEntries(entries)));
}

if (file) {
  setKeyStore({
    async get(provider) {
      return read().get(provider);
    },
    async set(provider, key) {
      const entries = read();
      entries.set(provider, key);
      write(entries);
    },
    async delete(provider) {
      const entries = read();
      entries.delete(provider);
      write(entries);
    },
  });
} else {
  setKeyStore({ get: unavailable, set: unavailable, delete: unavailable });
}
