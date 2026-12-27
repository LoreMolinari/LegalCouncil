/**
 * Utility functions for the data layer.
 */

import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

/**
 * Generate a UUID v4 string using the Node.js crypto module.
 */
export function generateUuid(): string {
  return randomUUID();
}

/**
 * Get current ISO 8601 datetime string.
 */
export function nowIso(): string {
  return new Date().toISOString();
}

const ZONELESS_TIMESTAMP = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;

/**
 * A stored timestamp as ISO 8601 with its zone. Rows written by SQLite's `datetime('now')` (column
 * defaults, older builds) hold UTC as `YYYY-MM-DD HH:MM:SS` without a zone, which readers would
 * parse as local time; those get a `T` and `Z`. Any other value, `null` and `''` included, is
 * returned unchanged.
 */
export function isoTimestamp<T extends string | null>(value: T): T {
  if (value === null) return value;
  const match = ZONELESS_TIMESTAMP.exec(value);
  return (match ? `${match[1]}T${match[2]}Z` : value) as T;
}

/**
 * Update the columns of one row, the only dynamic UPDATE in the data layer.
 *
 * - `changes` keys are column names written as literals by the caller; a key whose value is
 *   `undefined` is left out, and `null` writes NULL.
 * - Nothing is written when no column changes, so an empty update leaves the row, including its
 *   timestamp, exactly as it was.
 * - `options.touch` names a timestamp column set to now whenever something changes.
 *
 * Returns the number of rows changed (0 or 1 for a key that is unique).
 */
export function updateRow(
  db: Database.Database,
  table: string,
  key: { column: string; value: string },
  changes: Record<string, string | number | null | undefined>,
  options: { touch?: string } = {},
): number {
  const entries: Array<[string, string | number | null]> = [];
  for (const [column, value] of Object.entries(changes)) {
    if (value !== undefined) entries.push([column, value]);
  }
  if (entries.length === 0) return 0;
  if (options.touch && !entries.some(([column]) => column === options.touch)) {
    entries.push([options.touch, nowIso()]);
  }
  const assignments = entries.map(([column]) => `${column} = ?`).join(', ');
  const result = db
    .prepare(`UPDATE ${table} SET ${assignments} WHERE ${key.column} = ?`)
    .run(...entries.map(([, value]) => value), key.value);
  return result.changes;
}
