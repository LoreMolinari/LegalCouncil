import type Database from 'better-sqlite3';
import { DURABLE_SCHEMA_DDL } from './durable-schema-ddl.js';

/**
 * Proposed version-10 DDL, deliberately not registered with the migration runner. The caller
 * must include this and its migration record in the same transaction. Existing names are errors,
 * not silently adopted. Foreign-key enforcement is the connection owner's responsibility.
 *
 * JSON is opaque to SQLite: callers must validate it and exclude provider credentials and other
 * secrets before writing. There are intentionally no credential columns. The future store must
 * also validate run hierarchy, ownership, fencing and state transitions; these tables alone do not.
 * quiesced is a trusted lease assertion, not a heartbeat: only a drained owner or verified
 * dead-owner recovery may set it, and a dispatched attempt can still make resume unsafe.
 */
export function applyDurableSchema(db: Database.Database): void {
  db.exec(DURABLE_SCHEMA_DDL);
}
