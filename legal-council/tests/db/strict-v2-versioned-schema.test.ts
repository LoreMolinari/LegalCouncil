import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { FINAL_SCHEMA_SQL } from '../../src/db/final-schema.js';
import {
  migrateFreshStrictV2Attempts,
  migrateStrictV2Attempts,
  STRICT_V2_ATTEMPT_MIGRATION_SQL,
  STRICT_V2_VERSION16_EXPECTATIONS as version16,
} from '../../src/db/strict-v2-attempt-migration.js';
import { STRICT_V2_SCHEMA_SQL } from '../../src/db/strict-v2-schema.js';
import { assertStrictV2VersionedSchema } from '../../src/db/strict-v2-versioned-schema.js';

function fixture(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(FINAL_SCHEMA_SQL);
  db.exec(STRICT_V2_SCHEMA_SQL);
  db.prepare('INSERT INTO _migrations (version, checksum) VALUES (10, ?)').run(
    createHash('sha256').update(STRICT_V2_SCHEMA_SQL).digest('hex'),
  );
  return db;
}

function installVersion16(db: Database.Database): void {
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => migrateStrictV2Attempts(db)).immediate();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function recordVersion16(db: Database.Database): void {
  db.prepare('INSERT INTO _migrations (version, checksum) VALUES (16, ?)').run(version16.checksum);
}

describe('strict v2 versioned schema guard', () => {
  it('accepts v10 and a real upgraded v16 schema with matching markers', () => {
    const db = fixture();
    try {
      expect(assertStrictV2VersionedSchema(db, version16)).toBe(10);
      installVersion16(db);
      recordVersion16(db);
      expect(assertStrictV2VersionedSchema(db, version16)).toBe(16);
    } finally {
      db.close();
    }
  });

  it('accepts a fresh rebuild and checks the real post-rename DDL and checksum', () => {
    const db = fixture();
    try {
      db.transaction(() => {
        migrateFreshStrictV2Attempts(db);
        recordVersion16(db);
      }).immediate();
      expect(version16.checksum).toBe(
        createHash('sha256').update(STRICT_V2_ATTEMPT_MIGRATION_SQL).digest('hex').slice(0, 16),
      );
      const actual = db
        .prepare("SELECT sql FROM main.sqlite_master WHERE name = 'strict_v2_attempts'")
        .pluck()
        .get();
      expect(actual).toBe(version16.tables.find(({ name }) => name === 'strict_v2_attempts')?.sql);
      expect(actual).toMatch(/^CREATE TABLE "strict_v2_attempts" \(/);
      expect(assertStrictV2VersionedSchema(db, version16)).toBe(16);
    } finally {
      db.close();
    }
  });

  it('accepts an upgraded database with existing referenced rows', () => {
    const db = fixture();
    try {
      db.exec(`
        INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
          VALUES ('case', 'civil', 'attore', '2025-01-01');
        INSERT INTO runs (id, case_id) VALUES ('root', 'case');
        INSERT INTO strict_v2_roots VALUES ('root', 2, 'engine', 'strict_initial_launch', X'7B7D', '${'a'.repeat(64)}', 10, 0, 1);
        INSERT INTO strict_v2_attempts VALUES ('root', 1, 7, 'identity', 'nonce', 'active', 'now', NULL);
        INSERT INTO strict_v2_journal VALUES ('root', 1, 2, 'op', 'test', 1, NULL, NULL, NULL, X'7B7D', '${'a'.repeat(64)}', NULL, 'now');
      `);
      installVersion16(db);
      recordVersion16(db);
      expect(assertStrictV2VersionedSchema(db, version16)).toBe(16);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('rejects either version/schema mismatch', () => {
    const db = fixture();
    try {
      recordVersion16(db);
      expect(() => assertStrictV2VersionedSchema(db, version16)).toThrow(/invalid/);
      db.exec('DELETE FROM _migrations WHERE version = 16');
      installVersion16(db);
      expect(() => assertStrictV2VersionedSchema(db, version16)).toThrow(/invalid/);
    } finally {
      db.close();
    }
  });

  it.each([
    'DELETE FROM _migrations WHERE version = 10',
    "UPDATE _migrations SET checksum = 'bad' WHERE version = 10",
    "INSERT INTO _migrations (version, checksum) VALUES (16, 'bad')",
    "INSERT INTO _migrations (version, checksum) VALUES (17, 'future')",
    'DROP TABLE _migrations',
    'DROP TABLE _migrations; CREATE TABLE _migrations (wrong TEXT)',
  ])('rejects missing or malformed history: %s', (change) => {
    const db = fixture();
    try {
      db.exec(change);
      expect(() => assertStrictV2VersionedSchema(db, version16)).toThrow(/invalid/);
    } finally {
      db.close();
    }
  });

  it.each([
    `DROP TRIGGER strict_v2_attempt_no_replace;
     CREATE TRIGGER strict_v2_attempt_no_replace BEFORE INSERT ON strict_v2_attempts BEGIN SELECT 1; END`,
    `DROP INDEX strict_v2_one_live_attempt;
     CREATE UNIQUE INDEX strict_v2_one_live_attempt ON strict_v2_attempts(root_id) WHERE state = 'active'`,
    `DROP TRIGGER strict_v2_journal_no_delete;
     CREATE TRIGGER strict_v2_journal_no_delete BEFORE DELETE ON strict_v2_journal BEGIN SELECT 1; END`,
  ])('rejects altered protections after the real rebuild: %s', (change) => {
    const db = fixture();
    try {
      installVersion16(db);
      recordVersion16(db);
      db.exec(change);
      expect(() => assertStrictV2VersionedSchema(db, version16)).toThrow(/invalid/);
    } finally {
      db.close();
    }
  });

  it('rejects duplicate and mistyped migration markers in a malformed table', () => {
    for (const rows of [
      `(${10}, '${createHash('sha256').update(STRICT_V2_SCHEMA_SQL).digest('hex')}'), (16, '${version16.checksum}'), (16, '${version16.checksum}')`,
      `('10', '${createHash('sha256').update(STRICT_V2_SCHEMA_SQL).digest('hex')}')`,
      `(${10}, '${createHash('sha256').update(STRICT_V2_SCHEMA_SQL).digest('hex')}'), ('16', '${version16.checksum}')`,
    ]) {
      const db = fixture();
      try {
        db.exec(`DROP TABLE _migrations;
          CREATE TABLE _migrations (version, checksum);
          INSERT INTO _migrations VALUES ${rows}`);
        expect(() => assertStrictV2VersionedSchema(db, version16)).toThrow(/invalid/);
      } finally {
        db.close();
      }
    }
  });

  it.each([
    'DROP TRIGGER strict_v2_attempt_no_delete',
    `DROP TRIGGER strict_v2_attempt_no_delete;
     CREATE TRIGGER strict_v2_attempt_no_delete BEFORE DELETE ON strict_v2_attempts BEGIN SELECT 1; END`,
    'DROP INDEX strict_v2_one_live_attempt',
    'DROP TABLE strict_v2_attempts',
  ])('rejects damaged expected tables and protections: %s', (change) => {
    const db = fixture();
    try {
      db.pragma('foreign_keys = OFF');
      db.exec(change);
      expect(() => assertStrictV2VersionedSchema(db, version16)).toThrow(/invalid/);
    } finally {
      db.close();
    }
  });

  it('rejects incomplete or malformed injected definitions', () => {
    const db = fixture();
    try {
      for (const expectations of [
        { ...version16, checksum: 'bad' },
        { ...version16, tables: version16.tables.slice(1) },
        { ...version16, protections: version16.protections.slice(1) },
        { ...version16, tables: [...version16.tables, version16.tables[0]] },
        {
          ...version16,
          protections: [{ name: 'fake', sql: 'SELECT 1' }, ...version16.protections],
        },
      ]) {
        expect(() => assertStrictV2VersionedSchema(db, expectations)).toThrow(/invalid/);
      }
    } finally {
      db.close();
    }
  });

  it('rejects foreign-key violations even when schema and markers match', () => {
    const db = fixture();
    try {
      db.pragma('foreign_keys = OFF');
      db.prepare(
        `INSERT INTO strict_v2_roots VALUES ('missing', 2, 'engine', 'strict_initial_launch', ?, ?, 5, 0, 1)`,
      ).run(Buffer.from('{}'), 'a'.repeat(64));
      expect(() => assertStrictV2VersionedSchema(db, version16)).toThrow(/invalid/);
    } finally {
      db.close();
    }
  });

  it('preserves operational database errors', () => {
    const db = fixture();
    try {
      const error = new Database.SqliteError('disk I/O error', 'SQLITE_IOERR');
      const prepare = vi.spyOn(db, 'prepare').mockImplementation(() => {
        throw error;
      });
      expect(() => assertStrictV2VersionedSchema(db, version16)).toThrow(error);
      prepare.mockRestore();
    } finally {
      db.close();
    }
    expect(() => assertStrictV2VersionedSchema(db, version16)).toThrow(
      /database connection is not open/i,
    );
  });
});
