/**
 * SQLite database connection management.
 * Creates the SQLite file at ~/.legal-council/legal-council.db
 * if it doesn't already exist, then runs migrations.
 */

import Database from 'better-sqlite3';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { applyMigrations } from './migrations.js';
import { dataDir } from './paths.js';

let _db: Database.Database | null = null;
/** Path the open connection was opened with (':memory:' for test databases). */
let _openPath: string | null = null;

/**
 * Options for creating/opening the database.
 */
export interface DbOptions {
  /** Path to the SQLite file. Defaults to ~/.legal-council/legal-council.db */
  path?: string;
  /** Whether to enable WAL mode for better concurrency. Default: true. */
  wal?: boolean;
  /** Whether to enforce foreign keys. Default: true. */
  foreignKeys?: boolean;
}

/**
 * Open (or create) the database connection.
 * Singletons per process — call once at startup.
 */
export function openDb(options: DbOptions = {}): Database.Database {
  const dbPath = options.path ?? join(dataDir(), 'legal-council.db');
  if (_db) {
    if (dbPath !== _openPath) {
      throw new Error(
        `openDb(): a database is already open at ${_openPath}; close it before opening ${dbPath}.`,
      );
    }
    return _db;
  }
  assertTestSafePath(dbPath);

  if (dbPath !== ':memory:') preparePrivateFiles(dbPath);

  const db = new Database(dbPath, { readonly: false, timeout: 5000 });
  try {
    configure(db, options);
    applyMigrations(db);
  } catch (error) {
    db.close();
    throw error;
  }
  _db = db;
  _openPath = dbPath;
  return db;
}

function configure(db: Database.Database, options: DbOptions): void {
  // Enable WAL mode for better read concurrency
  if (options.wal !== false) {
    db.pragma('journal_mode = WAL');
  }

  db.pragma('synchronous = FULL');
  // Zero deleted content in the pages written from now on. Earlier page versions stay in the WAL
  // until a checkpoint overwrites them; case erasure runs a TRUNCATE checkpoint for that.
  db.pragma('secure_delete = ON');

  if (options.foreignKeys !== false) {
    db.pragma('foreign_keys = ON');
  }

  // Enable recursive triggers (NOT strict tables — strict is a deliberate schema
  // decision).
  db.pragma('recursive_triggers = ON');
}

/**
 * The database holds full document text, so it must be readable only by the user whatever the
 * umask. The file is created 0600 before SQLite opens it: SQLite gives the -wal and -shm files it
 * creates later the database file's mode. Files an earlier version left readable are tightened.
 * The directory is tightened only when it is Legal Council's own data directory.
 */
function preparePrivateFiles(dbPath: string): void {
  const dir = dirname(dbPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (resolve(dir) === resolve(dataDir())) chmodSync(dir, 0o700);
  closeSync(openSync(dbPath, 'a', 0o600));
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
    if (existsSync(path)) chmodSync(path, 0o600);
  }
}

/**
 * Under the test runner (VITEST is set) a database file must be in the OS temp directory. The test
 * setup points HOME there, so the default path is inside it as well. Any other path is refused
 * before a file is created, so no test can open the user's database. ':memory:' is always allowed.
 */
function assertTestSafePath(dbPath: string): void {
  if (!process.env.VITEST || dbPath === ':memory:') return;
  const target = realTarget(resolve(dbPath));
  const roots = [resolve(tmpdir()), realpathSync(tmpdir())];
  if (roots.some((root) => target === root || target.startsWith(root + sep))) return;
  throw new Error(
    `Refusing to open ${dbPath} from a test: test databases must be in memory (openTestDb()) or in the temp directory.`,
  );
}

/** The path with every symlink resolved; for a file not yet created, through its nearest existing
 * ancestor, so a temp-directory link cannot lead to a database elsewhere. */
function realTarget(path: string): string {
  const missing: string[] = [];
  let current = path;
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    const parent = dirname(current);
    if (parent === current) break;
    missing.unshift(basename(current));
    current = parent;
  }
  try {
    return join(realpathSync(current), ...missing);
  } catch {
    // A dangling symlink leads nowhere that can be checked.
    return '';
  }
}

/**
 * Close the database connection and release resources.
 */
export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
    _openPath = null;
  }
}

/**
 * Reset the database connection (for testing).
 */
export function resetDb(): void {
  closeDb();
}

/**
 * Create a temporary in-memory database for testing.
 * Throws if a non-memory database is already open (prevents accidentally
 * returning the user's production database).
 */
export function openTestDb(): Database.Database {
  if (_db && _db.memory === false) {
    throw new Error(
      'openTestDb() refused: a non-memory database is already open. ' +
        'Close it first or reset with resetDb().',
    );
  }
  return openDb({ path: ':memory:' });
}
