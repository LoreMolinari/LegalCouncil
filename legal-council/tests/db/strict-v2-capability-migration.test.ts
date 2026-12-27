import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from '../../src/db/strict-v2-attempt-migration.js';
import {
  STRICT_V2_CAPABILITY_CHECKSUM,
  STRICT_V2_CAPABILITY_SQL,
} from '../../src/db/strict-v2-capability-migration.js';
import { assertStrictV2VersionedSchema } from '../../src/db/strict-v2-versioned-schema.js';

function fresh(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db);
  return db;
}

function revertTo16(db: Database.Database): void {
  db.exec(`DROP TABLE strict_v2_generation_pricing_evidence;
    DELETE FROM _migrations WHERE version = 19;
    DROP TABLE strict_v2_parent_provenance;
    DELETE FROM _migrations WHERE version = 18;
    DROP TABLE strict_v2_spawn_capability_bindings;
    DROP TABLE strict_v2_spawn_capabilities;
    DELETE FROM _migrations WHERE version = 17`);
}

function insertAttempt(db: Database.Database): void {
  db.exec(`
    INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
      VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id) VALUES ('root', 'case');
    INSERT INTO strict_v2_roots VALUES ('root', 2, 'engine', 'strict_initial_launch',
      X'7B7D', '${'a'.repeat(64)}', 10, 0, 1);
    INSERT INTO strict_v2_attempts VALUES ('root', 1, NULL, NULL, 'nonce', 'unbound', 'now', NULL);
  `);
}

describe('v17 pre-spawn capability schema', () => {
  it('installs and verifies a fresh schema with matching marker', () => {
    const db = fresh();
    try {
      expect(db.prepare('SELECT checksum FROM _migrations WHERE version = 17').pluck().get()).toBe(
        STRICT_V2_CAPABILITY_CHECKSUM,
      );
      expect(assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS)).toBe(18);
      expect(applyMigrations(db)).toMatchObject({ applied: false, version: 19 });
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('upgrades v16 without changing existing attempt evidence', () => {
    const db = fresh();
    try {
      revertTo16(db);
      insertAttempt(db);
      const attempts = db.prepare('SELECT * FROM strict_v2_attempts').all();
      expect(assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS)).toBe(16);
      expect(applyMigrations(db)).toMatchObject({ applied: true, version: 19 });
      expect(db.prepare('SELECT checksum FROM _migrations WHERE version = 17').pluck().get()).toBe(
        STRICT_V2_CAPABILITY_CHECKSUM,
      );
      expect(db.prepare('SELECT * FROM strict_v2_attempts').all()).toEqual(attempts);
      expect(db.prepare('SELECT * FROM strict_v2_spawn_capabilities').all()).toEqual([]);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('enforces hash format, unique capabilities, one binding, and immutable evidence', () => {
    const db = fresh();
    try {
      insertAttempt(db);
      const insert = db.prepare('INSERT INTO strict_v2_spawn_capabilities VALUES (?, ?, ?, ?)');
      for (const hash of ['secret', 'A'.repeat(64), 'g'.repeat(64), 'a'.repeat(63)])
        expect(() => insert.run('root', 1, hash, 'now')).toThrow();
      expect(() => insert.run('missing', 1, 'a'.repeat(64), 'now')).toThrow();
      insert.run('root', 1, 'a'.repeat(64), 'now');
      expect(() => insert.run('root', 1, 'b'.repeat(64), 'now')).toThrow();
      expect(() =>
        db.exec(`INSERT OR REPLACE INTO strict_v2_spawn_capabilities
          VALUES ('root', 1, '${'b'.repeat(64)}', 'now')`),
      ).toThrow();
      expect(() =>
        db.exec("UPDATE strict_v2_spawn_capabilities SET created_at = 'later'"),
      ).toThrow();
      expect(() => db.exec('DELETE FROM strict_v2_spawn_capabilities')).toThrow();
      db.exec(
        "INSERT INTO strict_v2_spawn_capability_bindings VALUES ('root', 1, 42, 'worker', 'now')",
      );
      expect(() =>
        db.exec(
          "INSERT OR REPLACE INTO strict_v2_spawn_capability_bindings VALUES ('root', 1, 43, 'other', 'now')",
        ),
      ).toThrow();
      expect(() =>
        db.exec('UPDATE strict_v2_spawn_capability_bindings SET worker_pid = 43'),
      ).toThrow();
      expect(() => db.exec('DELETE FROM strict_v2_spawn_capability_bindings')).toThrow();
    } finally {
      db.close();
    }
  });

  it('rolls back v17 DDL and marker on a later name collision', () => {
    const db = fresh();
    try {
      revertTo16(db);
      db.exec('CREATE TABLE strict_v2_spawn_capability_bindings (collision TEXT)');
      const schema = db
        .prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name')
        .all();
      expect(() => applyMigrations(db)).toThrow();
      expect(
        db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
      ).toEqual(schema);
      expect(db.prepare('SELECT 1 FROM _migrations WHERE version = 17').get()).toBeUndefined();
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally {
      db.close();
    }
  });

  it.each([
    'DROP TABLE strict_v2_spawn_capability_bindings',
    'DROP TRIGGER strict_v2_spawn_capability_no_update',
    "UPDATE _migrations SET checksum = 'bad' WHERE version = 17",
    'DELETE FROM _migrations WHERE version = 16',
    'DELETE FROM _migrations WHERE version = 17',
  ])('fails closed when v17 evidence or history is damaged: %s', (change) => {
    const db = fresh();
    try {
      db.exec(change);
      expect(() => assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS)).toThrow(
        /invalid/,
      );
    } finally {
      db.close();
    }
  });

  it('refuses to reconstruct a missing v16 marker after v17', () => {
    const db = fresh();
    try {
      db.exec('DELETE FROM _migrations WHERE version = 16');
      expect(() => applyMigrations(db)).toThrow(/attempt marker missing/);
    } finally {
      db.close();
    }
  });

  it('rejects partial v17 DDL even without a v17 marker', () => {
    const db = fresh();
    try {
      revertTo16(db);
      db.exec(STRICT_V2_CAPABILITY_SQL);
      expect(() => assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS)).toThrow(
        /invalid/,
      );
      expect(() => applyMigrations(db)).toThrow();
      expect(db.prepare('SELECT 1 FROM _migrations WHERE version = 17').get()).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
