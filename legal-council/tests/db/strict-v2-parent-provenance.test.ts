import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from '../../src/db/strict-v2-attempt-migration.js';
import {
  STRICT_V2_PARENT_PROVENANCE_CHECKSUM,
  STRICT_V2_PARENT_PROVENANCE_SQL,
} from '../../src/db/strict-v2-parent-provenance.js';
import { assertStrictV2VersionedSchema } from '../../src/db/strict-v2-versioned-schema.js';

function fresh(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.pragma('recursive_triggers = ON');
  applyMigrations(db);
  return db;
}

function revertTo17(db: Database.Database): void {
  db.exec(`DROP TABLE strict_v2_generation_pricing_evidence;
    DELETE FROM _migrations WHERE version = 19;
    DROP TABLE strict_v2_parent_provenance;
    DELETE FROM _migrations WHERE version = 18`);
}

describe('v18 parent provenance schema', () => {
  it('installs on a fresh database and upgrades v17 without backfilling', () => {
    const db = fresh();
    try {
      expect(db.prepare('SELECT checksum FROM _migrations WHERE version = 18').pluck().get()).toBe(
        STRICT_V2_PARENT_PROVENANCE_CHECKSUM,
      );
      revertTo17(db);
      expect(assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS)).toBe(17);
      expect(applyMigrations(db)).toMatchObject({ applied: true, version: 19 });
      expect(db.prepare('SELECT checksum FROM _migrations WHERE version = 18').pluck().get()).toBe(
        STRICT_V2_PARENT_PROVENANCE_CHECKSUM,
      );
      expect(db.prepare('SELECT * FROM strict_v2_parent_provenance').all()).toEqual([]);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('enforces provenance foreign keys and append-only records', () => {
    const db = fresh();
    try {
      db.exec(`
        INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
          VALUES ('case', 'civil', 'attore', '2025-01-01');
        INSERT INTO runs (id, case_id) VALUES ('root', 'case');
        INSERT INTO strict_v2_roots VALUES ('root', 2, 'engine', 'strict_initial_launch',
          X'7B7D', '${'a'.repeat(64)}', 10, 0, 2);
        INSERT INTO strict_v2_attempts VALUES ('root', 2, NULL, NULL, 'nonce', 'unbound', 'now', NULL);
        INSERT INTO strict_v2_spawn_capabilities VALUES ('root', 2, '${'b'.repeat(64)}', 'now');
      `);
      expect(() =>
        db.exec("INSERT INTO strict_v2_parent_provenance VALUES ('missing', 2, 'request', 'now')"),
      ).toThrow();
      db.exec("INSERT INTO strict_v2_parent_provenance VALUES ('root', 2, 'request', 'now')");
      expect(() =>
        db.exec("UPDATE strict_v2_parent_provenance SET request_id = 'other'"),
      ).toThrow();
      expect(() => db.exec('DELETE FROM strict_v2_parent_provenance')).toThrow();
      expect(() =>
        db.exec(
          "INSERT OR REPLACE INTO strict_v2_parent_provenance VALUES ('root', 2, 'x', 'now')",
        ),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it.each([
    'DROP TABLE strict_v2_parent_provenance',
    'DROP TRIGGER strict_v2_parent_provenance_no_update',
    "UPDATE _migrations SET checksum = 'bad' WHERE version = 18",
    'DELETE FROM _migrations WHERE version = 18',
    'DELETE FROM _migrations WHERE version = 17',
  ])('refuses damaged provenance evidence: %s', (change) => {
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

  it('refuses to recreate missing v17 history', () => {
    const db = fresh();
    try {
      db.exec('DELETE FROM _migrations WHERE version = 17');
      expect(() => applyMigrations(db)).toThrow(/capability marker missing/);
    } finally {
      db.close();
    }
  });

  it('rolls back v18 migration when a trigger name collides', () => {
    const db = fresh();
    try {
      revertTo17(db);
      db.exec(`CREATE TRIGGER strict_v2_parent_provenance_no_update
        BEFORE UPDATE ON runs BEGIN SELECT 1; END`);
      const schema = db
        .prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name')
        .all();
      expect(() => applyMigrations(db)).toThrow();
      expect(
        db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
      ).toEqual(schema);
      expect(db.prepare('SELECT 1 FROM _migrations WHERE version = 18').get()).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('rejects partial v18 DDL without a marker', () => {
    const db = fresh();
    try {
      revertTo17(db);
      db.exec(STRICT_V2_PARENT_PROVENANCE_SQL);
      expect(() => assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS)).toThrow(
        /invalid/,
      );
      expect(() => applyMigrations(db)).toThrow();
    } finally {
      db.close();
    }
  });
});
