import type Database from 'better-sqlite3';
import type { DocumentClassification } from '../types/domain.js';
import {
  DOCUMENTS_TABLE_BODY,
  FINAL_SCHEMA_SQL,
  RUNS_TABLE_BODY,
  TRANSCRIPTS_TABLE_BODY,
} from './final-schema.js';

/**
 * Legacy document classifications folded into the canonical six. Only the
 * four values the v1 CHECK allowed and the canonical set lacks are listed:
 * - `proof` → `evidence`;
 * - `contract`, `letter` and `judgment` → `other`. `judgment` is a court ruling, not a party's
 *   defence, so it must not become `defense`.
 */
const LEGACY_CLASSIFICATION_FOLD: Readonly<Record<string, DocumentClassification>> = {
  contract: 'other',
  letter: 'other',
  judgment: 'other',
  proof: 'evidence',
};

/**
 * Bring a database created by an earlier build to the final shape, keeping every row.
 *
 * - `cases.name` and `api_keys.label` are added when missing (additive, nullable).
 * - `runs`, `transcripts` and `documents` are rebuilt to the final definition: their legacy CHECKs,
 *   column sets and defaults differ, and SQLite cannot change those in place. `documents` also maps
 *   its legacy classification values (LEGACY_CLASSIFICATION_FOLD); the rebuilt CHECK rejects any
 *   value outside the canonical six, so an unmapped value rolls the whole adoption back.
 * - Every other table is left as it is.
 * - Missing tables and indexes are created from FINAL_SCHEMA_SQL.
 */
export function adoptLegacySchema(db: Database.Database): void {
  ensureColumn(db, 'cases', 'name', 'TEXT');
  ensureColumn(db, 'api_keys', 'label', 'TEXT');
  rebuildTable(db, 'runs', RUNS_TABLE_BODY, () => ({}));
  rebuildTable(db, 'documents', DOCUMENTS_TABLE_BODY, () => ({
    classification: classificationFoldSql(),
  }));
  rebuildTable(db, 'transcripts', TRANSCRIPTS_TABLE_BODY, (legacy) => {
    // Legacy builds stored the time in `timestamp` or `created_at`; the engine reads `timestamp`.
    const timestamp = legacy.has('timestamp')
      ? 'timestamp'
      : legacy.has('created_at')
        ? 'created_at'
        : "''";
    if (!legacy.has('created_at')) {
      return { timestamp, created_at: timestamp === "''" ? "datetime('now')" : timestamp };
    }
    // created_at was an empty string on rows written before it had a value; use the row's own time.
    return {
      timestamp,
      created_at: `CASE WHEN created_at = '' THEN ${timestamp} ELSE created_at END`,
    };
  });
  db.exec(FINAL_SCHEMA_SQL);
}

/** SQL expression that maps a legacy classification to its canonical value, else keeps it. */
function classificationFoldSql(): string {
  const arms = Object.entries(LEGACY_CLASSIFICATION_FOLD).map(
    ([from, to]) => `WHEN '${from}' THEN '${to}'`,
  );
  return `CASE classification ${arms.join(' ')} ELSE classification END`;
}

/**
 * Rebuild `table` from `body` (the final column definitions), copying every row. Columns that exist
 * in both are copied as they are; `backfill` supplies expressions for the others (and overrides).
 * A table that does not exist is left for FINAL_SCHEMA_SQL to create. Throws, and so rolls the
 * migration back, when the copy does not contain every row.
 */
function rebuildTable(
  db: Database.Database,
  table: string,
  body: string,
  backfill: (legacyColumns: Set<string>) => Record<string, string>,
): void {
  const legacy = columnNames(db, table);
  if (legacy.size === 0) return;

  const temporary = `${table}__adopt`;
  db.exec(`CREATE TABLE ${temporary} (${body})`);

  const overrides = backfill(legacy);
  const copy = new Map<string, string>();
  for (const column of columnNames(db, temporary)) {
    if (column in overrides) copy.set(column, overrides[column]);
    else if (legacy.has(column)) copy.set(column, column);
  }
  const columns = [...copy.keys()];
  db.exec(`
    INSERT INTO ${temporary} (${columns.join(', ')})
      SELECT ${columns.map((column) => copy.get(column)).join(', ')} FROM ${table};
  `);
  const original = rowCount(db, table);
  const copied = rowCount(db, temporary);
  if (copied !== original) {
    throw new Error(`Adopting ${table}: copied ${copied} of ${original} rows`);
  }
  db.exec(`
    DROP TABLE ${table};
    ALTER TABLE ${temporary} RENAME TO ${table};
  `);
}

function rowCount(db: Database.Database, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function ensureColumn(
  db: Database.Database,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = columnNames(db, table);
  if (columns.size > 0 && !columns.has(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/** Column names of `table`; empty when the table does not exist. */
function columnNames(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}
