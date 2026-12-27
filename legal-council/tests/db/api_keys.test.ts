import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import {
  applyMigrations,
  createApiKey,
  deleteApiKey,
  getApiKeyByProvider,
  hasApiKeyForProvider,
  listApiKeys,
  openTestDb,
  resetDb,
} from '../../src/db/index.js';
import { freshTestDb } from '../helpers/db-fixtures.js';

afterAll(() => {
  resetDb();
});

describe('api_keys', () => {
  let db: Database.Database;

  beforeEach(() => {
    resetDb();
    db = openTestDb();
    applyMigrations(db);
  });

  describe('one record per provider', () => {
    it('refuses a second record for a provider, so none can shadow the first', () => {
      createApiKey(db, { id: 'key-1', provider: 'openai', key_hash: 'hash-1' });
      expect(() =>
        createApiKey(db, { id: 'key-2', provider: 'openai', key_hash: 'hash-2' }),
      ).toThrow(/UNIQUE constraint failed: api_keys.provider/);
    });
  });

  describe('hasApiKeyForProvider', () => {
    it('is false when the provider has no key record', () => {
      expect(hasApiKeyForProvider(db, 'openai')).toBe(false);
    });

    it('is true only for the provider that has a key record', () => {
      createApiKey(db, { id: 'key-1', provider: 'openai', key_hash: 'hash' });
      expect(hasApiKeyForProvider(db, 'openai')).toBe(true);
      expect(hasApiKeyForProvider(db, 'anthropic')).toBe(false);
    });

    it('is false again after the key record is deleted', () => {
      createApiKey(db, { id: 'key-1', provider: 'openai', key_hash: 'hash' });
      deleteApiKey(db, 'key-1');
      expect(hasApiKeyForProvider(db, 'openai')).toBe(false);
    });
  });
});

describe('api key CRUD', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = freshTestDb();
  });

  it('creates an api key record', () => {
    const k = createApiKey(db, {
      id: 'key-1',
      provider: 'anthropic',
      key_hash: 'sha256abcdef',
      label: 'Main key',
    });
    expect(k.provider).toBe('anthropic');
    expect(k.label).toBe('Main key');
  });

  it('gets a key by provider', () => {
    createApiKey(db, { id: 'key-1', provider: 'openai', key_hash: 'hash123' });
    const found = getApiKeyByProvider(db, 'openai');
    expect(found).toBeDefined();
  });

  it('lists api keys', () => {
    createApiKey(db, { id: 'k1', provider: 'openai', key_hash: 'h1' });
    createApiKey(db, { id: 'k2', provider: 'anthropic', key_hash: 'h2' });
    expect(listApiKeys(db)).toHaveLength(2);
  });

  it('deletes an api key', () => {
    createApiKey(db, { id: 'key-1', provider: 'openai', key_hash: 'h' });
    expect(deleteApiKey(db, 'key-1')).toBe(true);
    expect(listApiKeys(db)).toHaveLength(0);
  });
});
