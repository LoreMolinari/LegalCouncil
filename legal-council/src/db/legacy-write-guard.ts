import type Database from 'better-sqlite3';
import { LegacyIsolationError } from '../types/legacy-isolation-error.js';
import { hasStrictRecoveryRecords } from './strict-v2-legacy-isolation.js';

/**
 * Check the connected run hierarchy inside the writer's transaction. Callers must acquire
 * an immediate transaction before calling this directly. When nested in a deferred transaction,
 * SQLite refuses an outdated read-to-write upgrade rather than committing over a competing writer.
 * A partially installed or malformed strict schema fails closed. This protects current
 * legacy adapters, not arbitrary SQL or older binaries. Strict writers must use their own paths.
 */
export function assertLegacyWritable(db: Database.Database, ids: readonly string[]): void {
  if (!db.inTransaction) throw new Error('Legacy isolation requires a write transaction');
  if (hasStrictRecoveryRecords(db, ids)) throw new LegacyIsolationError();
}

export function legacyWrite<T>(db: Database.Database, ids: readonly string[], write: () => T): T {
  return db
    .transaction(() => {
      assertLegacyWritable(db, ids);
      return write();
    })
    .immediate();
}

/**
 * Case deletion must check every run before removing any related rows.
 * Fails closed if any strict records exist for the case.
 */
export function legacyCaseWrite<T>(db: Database.Database, caseId: string, write: () => T): T {
  return db
    .transaction(() => {
      const ids = db
        .prepare('SELECT id FROM runs WHERE case_id = ?')
        .pluck()
        .all(caseId) as string[];
      // Even an empty case must refuse a partial strict schema.
      return legacyWrite(db, ids.length ? ids : [''], write);
    })
    .immediate();
}
