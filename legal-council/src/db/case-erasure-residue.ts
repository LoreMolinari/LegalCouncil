/**
 * Clean up the copies of erased case text that SQLite can keep outside the live rows: earlier
 * page versions in the -wal file, and free space that builds before secure_delete left in the
 * database file.
 */

import type Database from 'better-sqlite3';
import { getAppState, setAppState } from './app-state.js';

/** app_state key recorded once VACUUM has removed the pre-secure_delete free-space residue. */
export const ERASURE_VACUUM_KEY = 'case_erasure.vacuumed';

const LIVE_ATTEMPT_STATES = ['unbound', 'active', 'draining'];

/** Best effort after an erasure commits: the erasure stands whatever happens here. */
export function clearErasureResidue(db: Database.Database): void {
  if (truncateWal(db)) vacuumOnce(db);
}

/**
 * `secure_delete` zeroes the new page versions, but the -wal file keeps the earlier frames holding
 * the case text, and a passive checkpoint never shrinks it. A TRUNCATE checkpoint copies the zeroed
 * pages into the database file and empties the -wal file. A reader in another connection can keep
 * it from finishing; the warning names no case data. Returns whether the -wal file was emptied.
 */
function truncateWal(db: Database.Database): boolean {
  if (db.memory) return false;
  try {
    const [result] = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    if (result?.busy === 0) return true;
  } catch {
    // The deletion already committed. The warning must not expose database details.
  }
  process.emitWarning(
    'Case erased, but older copies of its pages may remain in the -wal file until SQLite checkpoints it',
  );
  return false;
}

/**
 * Builds before secure_delete was set on worker connections left freed cells with case text in
 * the free space of shared pages. Since then every connection zeroes freed cells, so one VACUUM
 * per database removes that residue for good. VACUUM holds the write lock for the whole rebuild,
 * long enough on a large database to fail a concurrent worker, so it waits until no run or strict
 * attempt can be writing and a later erasure retries.
 */
function vacuumOnce(db: Database.Database): void {
  try {
    if (getAppState(db, ERASURE_VACUUM_KEY) === true) return;
    if (!hasLiveExecution(db)) {
      db.exec('VACUUM');
      setAppState(db, ERASURE_VACUUM_KEY, true);
      truncateWal(db);
      return;
    }
  } catch {
    // Busy or failed: warn below and retry on a later erasure.
  }
  process.emitWarning(
    'Case erased, but freed pages may keep older copies of its text until the database is vacuumed',
  );
}

function hasLiveExecution(db: Database.Database): boolean {
  if (db.prepare("SELECT 1 FROM runs WHERE parent_run_id IS NULL AND status = 'running'").get())
    return true;
  const strict = db
    .prepare(
      "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'strict_v2_attempts'",
    )
    .get();
  return (
    !!strict &&
    !!db
      .prepare(
        'SELECT 1 FROM main.strict_v2_attempts WHERE state IN (SELECT value FROM json_each(?)) LIMIT 1',
      )
      .get(JSON.stringify(LIVE_ATTEMPT_STATES))
  );
}
