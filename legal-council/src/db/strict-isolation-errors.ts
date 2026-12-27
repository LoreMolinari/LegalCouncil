import Database from 'better-sqlite3';

/** A malformed or incompatible schema cannot establish isolation. Other database failures,
 * including I/O, corruption and locking errors, must remain visible to the caller. */
export function schemaErrorMeansUnsafe(error: unknown): boolean {
  return error instanceof Database.SqliteError && error.code === 'SQLITE_ERROR';
}
