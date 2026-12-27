/**
 * Key/value application state (disclaimer acceptance, CLI configuration).
 * Values are JSON-encoded strings.
 */

import type Database from 'better-sqlite3';

export function getAppState<T = unknown>(db: Database.Database, key: string): T | undefined {
  const row = db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as
    { value: string } | undefined;
  if (!row) return undefined;
  return JSON.parse(row.value) as T;
}

/** Read several app-state values in one SQLite statement, so callers see one database snapshot. */
export function getAppStateEntries(
  db: Database.Database,
  keys: readonly string[],
): Map<string, unknown> {
  if (keys.length === 0) return new Map();
  const placeholders = keys.map(() => '?').join(', ');
  const rows = db
    .prepare(`SELECT key, value FROM app_state WHERE key IN (${placeholders})`)
    .all(...keys) as Array<{ key: string; value: string }>;
  return new Map(rows.map((row) => [row.key, JSON.parse(row.value) as unknown]));
}

export function setAppState(db: Database.Database, key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value));
}

export function deleteAppState(db: Database.Database, key: string): boolean {
  return db.prepare('DELETE FROM app_state WHERE key = ?').run(key).changes > 0;
}
