import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { strictSchemaState, strictSchemaTables } from './strict-isolation-schema.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from './strict-v2-attempt-migration.js';
import { strictV2ReservationReleased } from './strict-v2-root-event.js';
import { assertStrictV2VersionedSchema } from './strict-v2-versioned-schema.js';

export const STRICT_V2_SETTLEMENT_VERSION = 12;

export const STRICT_V2_SETTLEMENT_SQL = `
CREATE TABLE strict_v2_final_settlements (
  root_id TEXT PRIMARY KEY NOT NULL REFERENCES strict_v2_roots(root_id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  receipt_bytes BLOB NOT NULL CHECK (typeof(receipt_bytes) = 'blob'),
  receipt_sha256 TEXT NOT NULL CHECK (length(receipt_sha256) = 64 AND receipt_sha256 NOT GLOB '*[^0-9a-f]*'),
  FOREIGN KEY (root_id, generation) REFERENCES strict_v2_attempts(root_id, generation)
);
CREATE TRIGGER strict_v2_final_settlements_no_update BEFORE UPDATE ON strict_v2_final_settlements
BEGIN SELECT RAISE(ABORT, 'strict v2 final settlement is append-only'); END;
CREATE TRIGGER strict_v2_final_settlements_no_delete BEFORE DELETE ON strict_v2_final_settlements
BEGIN SELECT RAISE(ABORT, 'strict v2 final settlement is append-only'); END;
`;

const tables = strictSchemaTables(STRICT_V2_SETTLEMENT_SQL);
const triggers = [...STRICT_V2_SETTLEMENT_SQL.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\bEND;/g)].map(
  (match) => ({ name: match[1], sql: match[0].slice(0, -1) }),
);
export function strictV2SettlementBaseSchemaValid(db: Database.Database): boolean {
  try {
    assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS);
    return true;
  } catch {
    return false;
  }
}

export function strictV2SettlementSchemaValid(db: Database.Database): boolean {
  const migration = db
    .prepare('SELECT checksum FROM main._migrations WHERE version = ?')
    .get(STRICT_V2_SETTLEMENT_VERSION) as { checksum: string } | undefined;
  return (
    migration?.checksum ===
      createHash('sha256').update(STRICT_V2_SETTLEMENT_SQL).digest('hex').slice(0, 16) &&
    strictSchemaState(db, tables) === 'valid' &&
    triggers.every(({ name, sql }) => {
      const row = db.prepare('SELECT sql FROM main.sqlite_master WHERE name = ?').get(name) as
        { sql: string | null } | undefined;
      return row?.sql === sql;
    }) &&
    db.prepare('PRAGMA main.foreign_key_check(strict_v2_final_settlements)').all().length === 0
  );
}

/** False once a root has its final receipt or the user released its reservation. */
export function strictV2SettlementAvailable(db: Database.Database, rootId: string): boolean {
  return (
    strictV2SettlementSchemaValid(db) &&
    !strictV2ReservationReleased(db, rootId) &&
    !db.prepare('SELECT 1 FROM main.strict_v2_final_settlements WHERE root_id = ?').get(rootId)
  );
}
