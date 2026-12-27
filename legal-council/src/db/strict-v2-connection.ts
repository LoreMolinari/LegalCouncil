import Database from 'better-sqlite3';

// This is an in-process guard for our primitives, not protection from arbitrary SQL callers.
const activeWrites = new WeakSet<Database.Database>();

/** Configure before beginning a strict write, and repeat after every reconnect. */
export function prepareStrictV2Writer(db: Database.Database): void {
  if (db.inTransaction) throw new Error('Configure strict writer before its transaction');
  db.pragma('foreign_keys = ON');
  db.pragma('recursive_triggers = ON');
  db.pragma('synchronous = FULL');
  // Per connection: worker writes must zero freed case text like the main connection does.
  db.pragma('secure_delete = ON');
  assertStrictV2Writer(db);
}

/** Do not silently continue if another caller changed a connection pragma. */
function assertStrictV2Writer(db: Database.Database): void {
  if (
    db.pragma('foreign_keys', { simple: true }) !== 1 ||
    db.pragma('recursive_triggers', { simple: true }) !== 1 ||
    db.pragma('synchronous', { simple: true }) !== 2 ||
    db.pragma('secure_delete', { simple: true }) !== 1
  )
    throw new Error(
      'Strict v2 writer requires foreign_keys, recursive_triggers, synchronous=FULL and secure_delete',
    );
}

/** Require the transaction opened by strictV2Write, not just any SQLite transaction. */
export function assertStrictV2Transaction(db: Database.Database): void {
  assertStrictV2Writer(db);
  if (!activeWrites.has(db) || !db.inTransaction)
    throw new Error('Strict v2 mutation requires a strict immediate transaction');
}

/** A strict write owns its outermost immediate transaction; nesting would weaken that promise. */
export function strictV2Write<T>(db: Database.Database, write: () => T): T {
  if (db.inTransaction) throw new Error('Strict v2 write cannot nest inside another transaction');
  assertStrictV2Writer(db);
  return db
    .transaction(() => {
      assertStrictV2Writer(db);
      activeWrites.add(db);
      try {
        const result = write();
        if (
          result !== null &&
          (typeof result === 'object' || typeof result === 'function') &&
          typeof (result as { then?: unknown }).then === 'function'
        )
          throw new Error('Strict v2 write callback must be synchronous');
        return result;
      } finally {
        activeWrites.delete(db);
      }
    })
    .immediate();
}

/**
 * Every strict worker opens the shared database here. The wait outlasts a long write by the main
 * process, such as a case-erasure VACUUM, instead of failing the run with SQLITE_BUSY.
 */
export function openStrictV2Worker(path: string): Database.Database {
  return new Database(path, { fileMustExist: true, timeout: 30_000 });
}
