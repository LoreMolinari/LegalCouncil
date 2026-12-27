import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { assertAdmissionSchema } from '../../src/db/strict-v2-admission-schema.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from '../../src/db/strict-v2-attempt-migration.js';
import { hasStrictV2RecoveryRecords } from '../../src/db/strict-v2-legacy-isolation.js';
import { assertStrictV2VersionedSchema } from '../../src/db/strict-v2-versioned-schema.js';

function fresh(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db);
  return db;
}

describe('generation pricing migration and schema guards', () => {
  it.each([
    'DELETE FROM _migrations WHERE version = 18',
    'DROP TABLE strict_v2_parent_provenance; DELETE FROM _migrations WHERE version = 18',
  ])('refuses to reconstruct missing v18 history before v19: %s', (change) => {
    const db = fresh();
    try {
      db.exec(change);
      const history = db.prepare('SELECT * FROM main._migrations ORDER BY version').all();
      const schema = db
        .prepare('SELECT type, name, tbl_name, sql FROM main.sqlite_master ORDER BY type, name')
        .all();

      expect(() => applyMigrations(db)).toThrow(/parent provenance marker missing/);
      expect(db.prepare('SELECT * FROM main._migrations ORDER BY version').all()).toEqual(history);
      expect(
        db
          .prepare('SELECT type, name, tbl_name, sql FROM main.sqlite_master ORDER BY type, name')
          .all(),
      ).toEqual(schema);
      expect(() => assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS)).toThrow(
        /invalid/,
      );
      expect(hasStrictV2RecoveryRecords(db, 'unrelated')).toBe(true);
    } finally {
      db.close();
    }
  });

  it.each([
    [
      'extra main trigger',
      `CREATE TRIGGER injected AFTER INSERT ON strict_v2_generation_pricing_evidence
       BEGIN SELECT 1; END`,
    ],
    [
      'extra temporary trigger',
      `CREATE TEMP TRIGGER injected AFTER INSERT ON main.strict_v2_generation_pricing_evidence
       BEGIN SELECT 1; END`,
    ],
    [
      'extra index',
      'CREATE UNIQUE INDEX injected ON strict_v2_generation_pricing_evidence(evidence_sha256)',
    ],
  ])('rejects %s in current versioned guards', (_label, change) => {
    const db = fresh();
    try {
      db.exec(change);
      expect(() => assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS)).toThrow(
        /invalid/,
      );
      expect(() => db.transaction(() => assertAdmissionSchema(db)).deferred()).toThrow(/invalid/);
      expect(hasStrictV2RecoveryRecords(db, 'unrelated')).toBe(true);
    } finally {
      db.close();
    }
  });
});
