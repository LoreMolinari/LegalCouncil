/**
 * CRUD operations for the `api_keys` table.
 * Hash-only storage — real keys are kept in the OS keychain.
 */

import Database from 'better-sqlite3';
import { ApiKey, ApiKeyInsert } from './types.js';
import { generateUuid, isoTimestamp, nowIso, updateRow } from './utils.js';

/**
 * Create a new API key record.
 */
export function createApiKey(db: Database.Database, input: ApiKeyInsert): ApiKey {
  const id = input.id ?? generateUuid();
  db.prepare(
    `INSERT INTO api_keys (id, provider, key_hash, label, created_at)
       VALUES (?, ?, ?, ?, ?)`,
  ).run(id, input.provider, input.key_hash, input.label ?? null, nowIso());

  return getApiKeyById(db, id)!;
}

/** Every column of an api_keys row, in the order `toApiKey` reads them. Legacy columns are not read. */
const API_KEY_COLUMNS = 'id, provider, key_hash, label, created_at';

/** An `api_keys` row as SQLite returns it. */
interface ApiKeyRow {
  id: string;
  provider: string;
  key_hash: string;
  label: string | null;
  created_at: string;
}

/** The one mapper from a stored api_keys row to an ApiKey. Holds the hash only, never the key. */
function toApiKey(row: ApiKeyRow): ApiKey {
  return {
    id: row.id,
    provider: row.provider,
    key_hash: row.key_hash,
    label: row.label,
    created_at: isoTimestamp(row.created_at),
  };
}

/**
 * Get an API key record by ID.
 * Returns only the stored hash — never the real key.
 */
function getApiKeyById(db: Database.Database, id: string): ApiKey | undefined {
  const row = db.prepare(`SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE id = ?`).get(id) as
    ApiKeyRow | undefined;
  return row ? toApiKey(row) : undefined;
}

/**
 * Get an API key record by provider.
 */
export function getApiKeyByProvider(db: Database.Database, provider: string): ApiKey | undefined {
  const row = db
    .prepare(`SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE provider = ?`)
    .get(provider) as ApiKeyRow | undefined;
  return row ? toApiKey(row) : undefined;
}

/**
 * List all API key records.
 * Only returns provider, label, and hash — never the real key value.
 */
export function listApiKeys(db: Database.Database): ApiKey[] {
  return (
    db
      .prepare(`SELECT ${API_KEY_COLUMNS} FROM api_keys ORDER BY julianday(created_at) DESC`)
      .all() as ApiKeyRow[]
  ).map(toApiKey);
}

/**
 * Update an API key record (e.g., update the hash when key is rotated).
 */
export function updateApiKey(
  db: Database.Database,
  id: string,
  input: Partial<Pick<ApiKey, 'key_hash' | 'label'>>,
): ApiKey | undefined {
  if (!getApiKeyById(db, id)) return undefined;
  updateRow(
    db,
    'api_keys',
    { column: 'id', value: id },
    {
      key_hash: input.key_hash,
      label: input.label,
    },
  );
  return getApiKeyById(db, id);
}

/**
 * Delete an API key record.
 */
export function deleteApiKey(db: Database.Database, id: string): boolean {
  const existing = getApiKeyById(db, id);
  if (!existing) return false;

  db.prepare('DELETE FROM api_keys WHERE id = ?').run(id);
  return true;
}

/**
 * Check if an API key is configured for a provider.
 */
export function hasApiKeyForProvider(db: Database.Database, provider: string): boolean {
  const result = db
    .prepare('SELECT COUNT(*) AS count FROM api_keys WHERE provider = ?')
    .get(provider) as { count: number };
  return result.count > 0;
}
