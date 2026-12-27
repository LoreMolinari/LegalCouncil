// The database holds full extracted document text, so its directory and files must be private to
// the user whatever the umask, and deleted text must not stay readable in the file.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, openDb } from '../../src/db/connection.js';

let home: string;
let savedHome: string | undefined;
let savedUmask: number;

const mode = (path: string) => statSync(path).mode & 0o777;
const dataDir = () => join(home, '.legal-council');
const dbFile = () => join(dataDir(), 'legal-council.db');

beforeEach(() => {
  savedHome = process.env.HOME;
  savedUmask = process.umask(0o022);
  home = mkdtempSync(join(tmpdir(), 'lc-db-perms-'));
  process.env.HOME = home;
});

afterEach(() => {
  closeDb();
  process.umask(savedUmask);
  process.env.HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

function writeRow(db: Database.Database, text = 'x'): void {
  db.exec('CREATE TABLE IF NOT EXISTS scratch (body TEXT)');
  db.prepare('INSERT INTO scratch (body) VALUES (?)').run(text);
}

describe('database file permissions', () => {
  it('creates the data directory, database, WAL and shared-memory files private to the user', () => {
    const db = openDb();
    writeRow(db);
    expect(mode(dataDir())).toBe(0o700);
    for (const path of [dbFile(), `${dbFile()}-wal`, `${dbFile()}-shm`]) {
      expect(existsSync(path), path).toBe(true);
      expect(mode(path), path).toBe(0o600);
    }
  });

  it('tightens a data directory and database files an earlier version left readable', () => {
    mkdirSync(dataDir(), { mode: 0o755 });
    chmodSync(dataDir(), 0o755);
    const earlier = new Database(dbFile());
    earlier.pragma('journal_mode = WAL');
    writeRow(earlier);
    expect(mode(`${dbFile()}-wal`)).toBe(0o644);
    try {
      writeRow(openDb());
      expect(mode(dataDir())).toBe(0o700);
      for (const path of [dbFile(), `${dbFile()}-wal`, `${dbFile()}-shm`]) {
        expect(mode(path), path).toBe(0o600);
      }
    } finally {
      earlier.close();
    }
  });

  it('leaves no deleted text in the database file', () => {
    const marker = `DELETED-CASE-TEXT-${'z'.repeat(400)}`;
    const path = join(home, 'residue.db');
    const db = openDb({ path });
    writeRow(db, marker);
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.prepare('DELETE FROM scratch').run();
    db.pragma('wal_checkpoint(TRUNCATE)');
    const bytes = readFileSync(path);
    expect(bytes.includes(Buffer.from('DELETED-CASE-TEXT-'))).toBe(false);
  });
});
