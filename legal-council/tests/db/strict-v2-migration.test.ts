import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyMigrations, SCHEMA_VERSION } from '../../src/db/migrations.js';
import { closeDb, openDb } from '../../src/db/connection.js';
import { FINAL_SCHEMA_SQL, RETIRE_UNUSED_SCHEMA_SQL } from '../../src/db/final-schema.js';
import { STRICT_V2_SCHEMA_SQL } from '../../src/db/strict-v2-schema.js';
import { STRICT_V2_STARTUP_INTENT_SQL } from '../../src/db/strict-v2-startup-intent.js';
import { createRun } from '../../src/db/runs.js';
import { revertVersion16 } from './strict-v2-migration-fixture.js';

function version9(): Database.Database {
  const db = new Database(':memory:');
  db.exec(FINAL_SCHEMA_SQL + RETIRE_UNUSED_SCHEMA_SQL);
  const insert = db.prepare('INSERT INTO _migrations (version, checksum) VALUES (?, ?)');
  for (const [version, sql] of [
    [8, FINAL_SCHEMA_SQL],
    [9, RETIRE_UNUSED_SCHEMA_SQL],
  ] as const)
    insert.run(version, createHash('sha256').update(sql).digest('hex').slice(0, 16));
  return db;
}

describe('strict v2 migration', () => {
  it('applies and checksums v10 on fresh and v9 databases, preserving prototype records', () => {
    const fresh = new Database(':memory:');
    const db = version9();
    try {
      db.exec(
        "CREATE TABLE strict_runs (root_id TEXT); INSERT INTO strict_runs VALUES ('prototype')",
      );
      expect(applyMigrations(fresh).version).toBe(SCHEMA_VERSION);
      expect(applyMigrations(db).version).toBe(SCHEMA_VERSION);
      expect(db.prepare('SELECT * FROM strict_runs').all()).toEqual([{ root_id: 'prototype' }]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_roots').get()).toEqual({ n: 0 });
      expect(applyMigrations(db).applied).toBe(false);
      expect(db.prepare('SELECT checksum FROM _migrations WHERE version = 10').get()).toEqual({
        checksum: createHash('sha256').update(STRICT_V2_SCHEMA_SQL).digest('hex'),
      });
      db.prepare("UPDATE _migrations SET checksum = 'bad' WHERE version = 10").run();
      expect(() => applyMigrations(db)).toThrow(/Migration 10 checksum mismatch/);
    } finally {
      fresh.close();
      db.close();
    }
  });

  it('preserves a partial prototype and explains why unrelated legacy writes remain blocked', () => {
    const db = version9();
    try {
      db.exec(`CREATE TABLE strict_runs (root_id TEXT); INSERT INTO strict_runs VALUES ('prototype');
        INSERT INTO cases (id, procedure_type, role, proceeding_start_date) VALUES ('case', 'civil', 'attore', '2025-01-01')`);
      applyMigrations(db);
      expect(() =>
        createRun(db, {
          id: 'unrelated',
          case_id: 'case',
          procedure_id: 'p',
          procedure_version: '1',
          n_runs: 1,
          axes_json: '{}',
        }),
      ).toThrow(/schema is incomplete.*preserve the database and WAL.*do not delete evidence/i);
      expect(db.prepare('SELECT root_id FROM strict_runs').all()).toEqual([
        { root_id: 'prototype' },
      ]);
      expect(db.prepare('SELECT id FROM runs').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('rolls back the entire v10 DDL and record on name collision', () => {
    const db = version9();
    try {
      db.exec('CREATE TABLE strict_v2_journal (original TEXT)');
      expect(() => applyMigrations(db)).toThrow();
      expect(db.prepare('SELECT MAX(version) AS v FROM _migrations').get()).toEqual({ v: 9 });
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'strict_v2_roots'").get(),
      ).toBeUndefined();
      expect(db.pragma('table_info(strict_v2_journal)')).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'original' })]),
      );
    } finally {
      db.close();
    }
  });

  it('upgrades v11 without changing v10 evidence and checks the v12 checksum', () => {
    const db = version9();
    try {
      applyMigrations(db);
      revertVersion16(db);
      const sql =
        "SELECT name, sql FROM sqlite_master WHERE name LIKE 'strict_v2_%' AND name NOT LIKE 'strict_v2_final_settlements%' AND name NOT LIKE 'strict_v2_refusal_provenance%' AND name NOT LIKE 'strict_v2_accepted_provenance%' AND name NOT LIKE 'strict_v2_startup_intents%' AND name NOT LIKE 'strict_v2_attempt%' AND name NOT LIKE 'strict_v2_spawn_capabilit%' AND name NOT LIKE 'strict_v2_parent_provenance%' AND name NOT LIKE 'strict_v2_generation_pricing_evidence%' AND name <> 'strict_v2_one_live_attempt' ORDER BY name";
      db.exec(
        'DROP TABLE strict_v2_startup_intents; DROP TABLE strict_v2_accepted_provenance; DROP TABLE strict_v2_refusal_provenance; DROP TABLE strict_v2_final_settlements; DELETE FROM _migrations WHERE version IN (12, 13, 14, 15);',
      );
      const before = db.prepare(sql).all();
      expect(applyMigrations(db).version).toBe(SCHEMA_VERSION);
      expect(db.prepare(sql).all()).toEqual(before);
      expect(db.prepare('SELECT * FROM strict_v2_final_settlements').all()).toEqual([]);
      db.prepare("UPDATE _migrations SET checksum = 'bad' WHERE version = 12").run();
      expect(() => applyMigrations(db)).toThrow(/Migration 12 checksum mismatch/);
    } finally {
      db.close();
    }
  });

  it('rolls back the v12 migration on a table collision', () => {
    const db = version9();
    try {
      applyMigrations(db);
      revertVersion16(db);
      db.exec(`DROP TABLE strict_v2_startup_intents; DROP TABLE strict_v2_accepted_provenance; DROP TABLE strict_v2_refusal_provenance; DROP TABLE strict_v2_final_settlements; DELETE FROM _migrations WHERE version IN (12, 13, 14, 15);
        CREATE TABLE strict_v2_final_settlements (original TEXT);`);
      expect(() => applyMigrations(db)).toThrow();
      expect(db.prepare('SELECT MAX(version) AS v FROM _migrations').get()).toEqual({ v: 11 });
      expect(db.prepare('PRAGMA table_info(strict_v2_final_settlements)').all()).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'original' })]),
      );
    } finally {
      db.close();
    }
  });

  it('adds refusal provenance without backfilling existing decisions', () => {
    const db = version9();
    try {
      applyMigrations(db);
      revertVersion16(db);
      db.exec(`
        INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
          VALUES ('case', 'civil', 'attore', '2025-01-01');
        INSERT INTO runs (id, case_id) VALUES ('root', 'case');
        INSERT INTO strict_v2_roots VALUES ('root', 2, 'engine', 'strict_initial_launch',
          X'7B7D', '${'0'.repeat(64)}', 10, 0, 1);
        INSERT INTO strict_v2_resume_decisions VALUES ('root', 'old', X'7B7D',
          '${'0'.repeat(64)}', 'rejected', 'admission_unavailable', X'7B7D',
          '${'0'.repeat(64)}', NULL, 'now');
        DROP TABLE strict_v2_startup_intents;
        DROP TABLE strict_v2_accepted_provenance;
        DROP TABLE strict_v2_refusal_provenance;
        DELETE FROM _migrations WHERE version IN (13, 14, 15);
      `);
      expect(applyMigrations(db).version).toBe(SCHEMA_VERSION);
      expect(db.prepare('SELECT request_id FROM strict_v2_resume_decisions').all()).toEqual([
        { request_id: 'old' },
      ]);
      expect(db.prepare('SELECT * FROM strict_v2_refusal_provenance').all()).toEqual([]);
      db.prepare("UPDATE _migrations SET checksum = 'bad' WHERE version = 13").run();
      expect(() => applyMigrations(db)).toThrow(/Migration 13 checksum mismatch/);
    } finally {
      db.close();
    }
  });

  it('rolls back v13 on a trigger collision and preserves existing evidence', () => {
    const db = version9();
    try {
      applyMigrations(db);
      revertVersion16(db);
      db.exec(`
        DROP TABLE strict_v2_startup_intents;
        DROP TABLE strict_v2_accepted_provenance;
        DROP TABLE strict_v2_refusal_provenance;
        DELETE FROM _migrations WHERE version IN (13, 14, 15);
        CREATE TABLE unrelated (value TEXT);
        INSERT INTO unrelated VALUES ('preserved');
        CREATE TRIGGER strict_v2_refusal_provenance_no_delete
          BEFORE DELETE ON unrelated BEGIN SELECT RAISE(ABORT, 'collision'); END;
      `);
      expect(() => applyMigrations(db)).toThrow();
      expect(db.prepare('SELECT MAX(version) AS version FROM _migrations').get()).toEqual({
        version: 12,
      });
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE name = 'strict_v2_refusal_provenance'")
          .get(),
      ).toBeUndefined();
      expect(db.prepare('SELECT * FROM unrelated').all()).toEqual([{ value: 'preserved' }]);
    } finally {
      db.close();
    }
  });

  it('does not recreate v13 after its marker is lost while a later marker survives', () => {
    const db = version9();
    try {
      applyMigrations(db);
      db.exec(`
        DROP TABLE strict_v2_refusal_provenance;
        DELETE FROM _migrations WHERE version = 13;
      `);
      expect(() => applyMigrations(db)).toThrow(/refusal provenance marker missing/);
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE name = 'strict_v2_refusal_provenance'")
          .get(),
      ).toBeUndefined();
      expect(
        db.prepare('SELECT version FROM _migrations WHERE version = 13').get(),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('upgrades v14, checks the v15 checksum, and reopens without changing the schema', () => {
    const db = version9();
    try {
      applyMigrations(db);
      revertVersion16(db);
      db.exec('DROP TABLE strict_v2_startup_intents; DELETE FROM _migrations WHERE version = 15');
      expect(applyMigrations(db).applied).toBe(true);
      expect(db.prepare('SELECT checksum FROM _migrations WHERE version = 15').get()).toEqual({
        checksum: createHash('sha256')
          .update(STRICT_V2_STARTUP_INTENT_SQL)
          .digest('hex')
          .slice(0, 16),
      });
      expect(applyMigrations(db).applied).toBe(false);
      db.prepare("UPDATE _migrations SET checksum = 'bad' WHERE version = 15").run();
      expect(() => applyMigrations(db)).toThrow(/Migration 15 checksum mismatch/);
    } finally {
      db.close();
    }
  });

  it.each([
    ['missing table', 'DROP TABLE strict_v2_startup_intents'],
    [
      'altered table',
      'DROP TABLE strict_v2_startup_intents; CREATE TABLE strict_v2_startup_intents (root_id TEXT)',
    ],
    [
      'orphaned intent',
      `INSERT INTO strict_v2_startup_intents VALUES ('missing', 'request', '{}', 'hash', 'nonce', 'now')`,
    ],
  ])('refuses reopening with a recorded v15 and %s', (_label, damage) => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-v15-migration-'));
    const path = join(dir, 'db.sqlite');
    const db = new Database(path);
    try {
      applyMigrations(db);
      db.pragma('foreign_keys = OFF');
      db.exec(damage);
      const before = db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all();
      db.close();
      expect(() => openDb({ path })).toThrow(/startup intent schema unavailable or invalid/i);
      const reopened = new Database(path);
      try {
        expect(
          reopened.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all(),
        ).toEqual(before);
        expect(
          reopened.prepare('SELECT version FROM _migrations WHERE version = 15').get(),
        ).toEqual({ version: 15 });
      } finally {
        reopened.close();
      }
    } finally {
      closeDb();
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not recreate v15 when its marker is missing before a later marker', () => {
    const db = version9();
    try {
      applyMigrations(db);
      db.exec(`
        DROP TABLE strict_v2_startup_intents;
        DELETE FROM _migrations WHERE version = 15;
      `);
      expect(() => applyMigrations(db)).toThrow(/startup intent marker missing/);
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'strict_v2_startup_intents'").get(),
      ).toBeUndefined();
      expect(
        db.prepare('SELECT version FROM _migrations WHERE version = 15').get(),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('rolls back v15 on a table collision and preserves existing evidence', () => {
    const db = version9();
    try {
      applyMigrations(db);
      revertVersion16(db);
      db.exec(`
        DROP TABLE strict_v2_startup_intents;
        DELETE FROM _migrations WHERE version = 15;
        CREATE TABLE strict_v2_startup_intents (original TEXT);
        INSERT INTO strict_v2_startup_intents VALUES ('preserved');
      `);
      expect(() => applyMigrations(db)).toThrow();
      expect(db.prepare('SELECT * FROM strict_v2_startup_intents').all()).toEqual([
        { original: 'preserved' },
      ]);
      expect(
        db.prepare('SELECT version FROM _migrations WHERE version = 15').get(),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
