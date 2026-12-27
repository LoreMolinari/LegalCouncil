import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { openDb, closeDb } from '../../src/db/connection.js';
import { FINAL_SCHEMA_SQL } from '../../src/db/final-schema.js';
import { STRICT_V2_SCHEMA_SQL } from '../../src/db/strict-v2-schema.js';
import { canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import { strictSchemaTables } from '../../src/db/strict-isolation-schema.js';
import { refreshHeartbeat, sumRunningCaps, updateRun } from '../../src/db/runs.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';

function seed(db: Database.Database): void {
  db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
    VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, status, owner_pid, cost_cap_usd)
    VALUES ('root', 'case', 'running', 999999, 5);`);
}

function removeV2(db: Database.Database): void {
  db.pragma('foreign_keys = OFF');
  for (const { name } of strictSchemaTables(STRICT_V2_SCHEMA_SQL).reverse()) {
    db.exec(`DROP TABLE ${name}`);
  }
  db.pragma('foreign_keys = ON');
}

describe('missing migrated strict v2 schema', () => {
  it('preserves reservations and refuses legacy writes after reopening a damaged database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-missing-v2-'));
    const path = join(dir, 'db.sqlite');
    let db = new Database(path);
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('foreign_keys = ON');
      applyMigrations(db);
      seed(db);
      db.exec("INSERT INTO runs (id, case_id, status) VALUES ('other', 'case', 'pending')");
      db.prepare(
        `INSERT INTO strict_v2_roots VALUES ('root', 2, 'engine', 'strict_initial_launch', ?, ?, 5, 0, 1)`,
      ).run(Buffer.from('{}'), canonicalJsonSha256({}));
      db.prepare(
        `INSERT INTO strict_v2_attempts VALUES ('root', 1, 999999, 'identity', 'nonce', 'active', 'now', NULL)`,
      ).run();
      // Simulate total schema loss in this disposable file, never a user database.
      removeV2(db);
      db.close();
      db = new Database(path);
      db.pragma('foreign_keys = ON');
      expect(applyMigrations(db).applied).toBe(false);
      const before = db.prepare('SELECT * FROM runs').all();
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('dead'), { code: 'ESRCH' });
      });
      expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
      expect(sumRunningCaps(db)).toBe(5);
      expect(() => refreshHeartbeat(db, 'root')).toThrow('Legacy write refused');
      expect(() => updateRun(db, 'other', { status: 'completed' })).toThrow('Legacy write refused');
      expect(() => updateRun(db, 'root', { status: 'errored' })).toThrow('Legacy write refused');
      expect(db.prepare('SELECT * FROM runs').all()).toEqual(before);
      expect(db.prepare('SELECT version FROM _migrations WHERE version = 10').get()).toBeDefined();
    } finally {
      vi.restoreAllMocks();
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses reopening when v10 and its schema are missing but a later marker survives', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-missing-v2-history-'));
    const path = join(dir, 'db.sqlite');
    const db = new Database(path);
    try {
      applyMigrations(db);
      seed(db);
      removeV2(db);
      db.exec('DELETE FROM _migrations WHERE version = 10');
      db.close();
      expect(() => openDb({ path })).toThrow(/inconsistent migration history/i);
      const reopened = new Database(path);
      try {
        expect(
          reopened.prepare('SELECT version FROM _migrations ORDER BY version').pluck().all(),
        ).toEqual([8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
        expect(
          reopened.prepare("SELECT name FROM sqlite_master WHERE name = 'strict_v2_roots'").get(),
        ).toBeUndefined();
        expect(() => updateRun(reopened, 'root', { status: 'errored' })).toThrow(
          'Legacy write refused',
        );
        expect(reopened.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
          'running',
        );
      } finally {
        reopened.close();
      }
    } finally {
      closeDb();
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats a later migration marker or malformed migration table as unsafe', () => {
    for (const marker of [
      "INSERT INTO _migrations (version, checksum) VALUES (11, 'future')",
      'DROP TABLE _migrations; CREATE TABLE _migrations (wrong_column TEXT)',
    ]) {
      const db = new Database(':memory:');
      try {
        db.exec(FINAL_SCHEMA_SQL);
        seed(db);
        db.exec(marker);
        expect(() => refreshHeartbeat(db, 'root')).toThrow('Legacy write refused');
        expect(
          db.prepare("SELECT heartbeat_at FROM runs WHERE id = 'root'").pluck().get(),
        ).toBeNull();
      } finally {
        db.close();
      }
    }
  });

  it('continues to permit legacy writes before v10 is installed', () => {
    const db = new Database(':memory:');
    try {
      db.exec(FINAL_SCHEMA_SQL);
      db.prepare("INSERT INTO _migrations (version, checksum) VALUES (9, 'old')").run();
      seed(db);
      expect(updateRun(db, 'root', { status: 'completed' })?.status).toBe('completed');
    } finally {
      db.close();
    }
  });
});
