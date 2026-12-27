import type Database from 'better-sqlite3';
import { STRICT_SCHEMA_V1_SQL } from './strict-v1-schema-definition.js';

export { STRICT_SCHEMA_V1_SQL } from './strict-v1-schema-definition.js';

/** Execute only inside the caller's transaction on a connection enforcing foreign keys. */
export function applyStrictSchemaV1(db: Database.Database): void {
  if (!db.inTransaction) throw new Error('Strict schema requires a caller-owned transaction');
  if (db.pragma('foreign_keys', { simple: true }) !== 1) {
    throw new Error('Strict schema requires foreign key enforcement');
  }
  db.exec(STRICT_SCHEMA_V1_SQL);
}
