import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { applyMigrations, SCHEMA_VERSION } from '../../src/db/migrations.js';

describe('future migration compatibility', () => {
  it('refuses a newer schema without applying missing migrations or changing evidence', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-future-migration-'));
    const path = join(directory, 'database.sqlite');
    const db = new Database(path);
    try {
      applyMigrations(db);
      db.prepare('INSERT INTO _migrations (version, checksum) VALUES (?, ?)').run(
        SCHEMA_VERSION + 1,
        'future',
      );
      db.prepare('DELETE FROM _migrations WHERE version = 11').run();
      const history = db.prepare('SELECT * FROM _migrations ORDER BY version').all();
      const schema = db
        .prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name')
        .all();

      expect(() => applyMigrations(db)).toThrow(
        `Database migration ${SCHEMA_VERSION + 1} is newer than this build`,
      );
      expect(db.prepare('SELECT * FROM _migrations ORDER BY version').all()).toEqual(history);
      expect(
        db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all(),
      ).toEqual(schema);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
