import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { FINAL_SCHEMA_SQL } from '../../src/db/final-schema.js';
import { STRICT_V2_SCHEMA_SQL } from '../../src/db/strict-v2-schema.js';
import {
  migrateFreshStrictV2Attempts,
  migrateStrictV2Attempts,
  STRICT_V2_ATTEMPT_VERSION,
} from '../../src/db/strict-v2-attempt-migration.js';

function freshFixture(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(FINAL_SCHEMA_SQL);
  db.exec(STRICT_V2_SCHEMA_SQL);
  return db;
}

function strictV2Fixture(): Database.Database {
  const db = freshFixture();
  db.exec(`
    INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
      VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, parent_run_id) VALUES ('root', 'case', NULL), ('child', 'case', 'root');
    INSERT INTO strict_v2_roots VALUES ('root', 2, 'engine', 'strict_initial_launch', X'7B7D', '${'a'.repeat(64)}', 10, 0, 1);
    INSERT INTO strict_v2_attempts VALUES ('root', 1, 7, 'identity', 'nonce', 'active', 'now', NULL);
    INSERT INTO strict_v2_checkpoints VALUES ('root', 'child', 0, X'7B7D', '${'a'.repeat(64)}');
  `);
  return db;
}

function upgrade(db: Database.Database): void {
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => migrateStrictV2Attempts(db)).immediate();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

describe('strict v2 attempt v16 foundation', () => {
  it('preserves v10 rows, references, and external trigger behavior', () => {
    const db = strictV2Fixture();
    try {
      db.exec(`
        INSERT INTO strict_v2_journal VALUES ('root', 1, 2, 'op', 'test', 1, NULL,
          NULL, NULL, X'7B7D', '${'0'.repeat(64)}', NULL, 'now');
        INSERT INTO strict_v2_operation_receipts VALUES ('op', 'root', 1, 'test',
          X'7B7D', '${'0'.repeat(64)}', X'7B7D', '${'0'.repeat(64)}');
        INSERT INTO strict_v2_call_receipts VALUES ('call', 'dispatch', 'op', 'root', 1,
          'child', 0, 0, X'7B7D', '${'0'.repeat(64)}');
        INSERT INTO strict_v2_resume_decisions VALUES ('root', 'request', X'7B7D',
          '${'0'.repeat(64)}', 'accepted', 'ok', X'7B7D', '${'0'.repeat(64)}', 1, 'now');
        CREATE TABLE trigger_log (value TEXT);
        CREATE TRIGGER external_attempt_reference AFTER INSERT ON trigger_log
          BEGIN SELECT count(*) FROM strict_v2_attempts; END;
      `);
      const before = db.prepare('SELECT * FROM strict_v2_attempts').all();
      const referencedTables = [
        'strict_v2_journal',
        'strict_v2_operation_receipts',
        'strict_v2_call_receipts',
        'strict_v2_resume_decisions',
      ];
      const foreignKeys = referencedTables.map((name) =>
        db.prepare(`PRAGMA foreign_key_list(${name})`).all(),
      );
      const evidence = referencedTables.map((name) => db.prepare(`SELECT * FROM ${name}`).all());
      upgrade(db);
      expect(STRICT_V2_ATTEMPT_VERSION).toBe(16);
      expect(db.prepare('SELECT * FROM strict_v2_attempts').all()).toEqual(before);
      expect(
        referencedTables.map((name) => db.prepare(`PRAGMA foreign_key_list(${name})`).all()),
      ).toEqual(foreignKeys);
      expect(referencedTables.map((name) => db.prepare(`SELECT * FROM ${name}`).all())).toEqual(
        evidence,
      );
      expect(db.pragma('foreign_key_check')).toEqual([]);
      db.exec("INSERT INTO trigger_log VALUES ('ok')");
      expect(() => db.exec('DELETE FROM strict_v2_attempts')).toThrow();
      expect(() => db.exec('UPDATE strict_v2_attempts SET worker_pid = 42')).toThrow();
      expect(() =>
        db.exec(
          "INSERT INTO strict_v2_journal VALUES ('root', 2, 2, 'bad', 'test', 99, NULL, NULL, NULL, X'7B7D', '" +
            '0'.repeat(64) +
            "', NULL, 'now')",
        ),
      ).toThrow(/FOREIGN KEY/);
    } finally {
      db.close();
    }
  });

  it('supports atomic binding and abandonment without permitting rebinding', () => {
    const db = strictV2Fixture();
    try {
      upgrade(db);
      db.exec("UPDATE strict_v2_attempts SET state = 'orphaned', ended_at = 'now'");
      db.exec(
        "INSERT INTO strict_v2_attempts VALUES ('root', 2, NULL, NULL, 'nonce2', 'unbound', 'now', NULL)",
      );
      expect(() =>
        db.exec(
          "INSERT INTO strict_v2_attempts VALUES ('root', 3, 7, 'owner', 'n', 'active', 'now', NULL)",
        ),
      ).toThrow();
      expect(() =>
        db.exec('UPDATE strict_v2_attempts SET worker_pid = 7 WHERE generation = 2'),
      ).toThrow();
      for (const invalidPid of ["'bogus'", '1.5', "X'01'", '9007199254740992']) {
        expect(() =>
          db.exec(
            `UPDATE strict_v2_attempts SET worker_pid = ${invalidPid}, process_identity = 'owner', state = 'active' WHERE generation = 2`,
          ),
        ).toThrow();
      }
      db.exec(
        "UPDATE strict_v2_attempts SET worker_pid = 7, process_identity = 'owner', state = 'active' WHERE generation = 2",
      );
      expect(() =>
        db.exec("UPDATE strict_v2_attempts SET process_identity = 'other' WHERE generation = 2"),
      ).toThrow();
      expect(() =>
        db.exec(
          "UPDATE strict_v2_attempts SET state = 'unbound', worker_pid = NULL, process_identity = NULL WHERE generation = 2",
        ),
      ).toThrow();
      db.exec(
        "UPDATE strict_v2_attempts SET state = 'draining' WHERE generation = 2; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later' WHERE generation = 2",
      );
      expect(() =>
        db.exec("UPDATE strict_v2_attempts SET ended_at = 'changed' WHERE generation = 2"),
      ).toThrow();
      db.exec(
        "INSERT INTO strict_v2_attempts VALUES ('root', 3, NULL, NULL, 'nonce3', 'unbound', 'now', NULL); UPDATE strict_v2_attempts SET state = 'abandoned', ended_at = 'later' WHERE generation = 3",
      );
      expect(() =>
        db.exec(
          "UPDATE strict_v2_attempts SET state = 'active', worker_pid = 7, process_identity = 'owner', ended_at = NULL WHERE generation = 3",
        ),
      ).toThrow();
      expect(() =>
        db.exec(
          "INSERT INTO strict_v2_attempts VALUES ('root', 4, NULL, 'partial', 'n', 'unbound', 'now', NULL)",
        ),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('supports an empty fresh table inside a foreign-keys-on transaction', () => {
    const db = freshFixture();
    try {
      db.transaction(() => {
        migrateFreshStrictV2Attempts(db);
      }).immediate();
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('fails closed on unsafe transaction, altered DDL, and collisions', () => {
    const db = strictV2Fixture();
    try {
      expect(() => migrateStrictV2Attempts(db)).toThrow(/transaction/);
      expect(() => db.transaction(() => migrateStrictV2Attempts(db))()).toThrow(/foreign_keys OFF/);
      expect(() => db.transaction(() => migrateFreshStrictV2Attempts(db))()).toThrow(/empty/);
      db.exec(
        'DROP TRIGGER strict_v2_attempt_no_delete; CREATE TRIGGER strict_v2_attempt_no_delete BEFORE DELETE ON strict_v2_attempts BEGIN SELECT 1; END',
      );
      expect(() => upgrade(db)).toThrow(/Unexpected old/);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
    const collision = strictV2Fixture();
    try {
      collision.exec('CREATE TABLE strict_v2_attempts__v16 (value TEXT)');
      expect(() => upgrade(collision)).toThrow(/collision/);
      expect(collision.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
    } finally {
      collision.close();
    }
    const temporaryView = strictV2Fixture();
    try {
      temporaryView.exec('CREATE TEMP VIEW attempt_view AS SELECT * FROM main.strict_v2_attempts');
      expect(() => upgrade(temporaryView)).toThrow(/temporary views/);
      expect(temporaryView.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(
        1,
      );
    } finally {
      temporaryView.close();
    }
  });

  it('rolls back when a legacy owner pid cannot satisfy the new constraints', () => {
    const db = strictV2Fixture();
    try {
      db.pragma('ignore_check_constraints = ON');
      db.exec(`
        DROP TRIGGER strict_v2_attempt_identity_immutable;
        UPDATE strict_v2_attempts SET worker_pid = 'bogus';
      `);
      const trigger = STRICT_V2_SCHEMA_SQL.match(
        /CREATE TRIGGER strict_v2_attempt_identity_immutable[\s\S]*?END;/,
      )![0];
      db.exec(trigger);
      db.pragma('ignore_check_constraints = OFF');
      expect(() => upgrade(db)).toThrow(/CHECK constraint/);
      expect(db.prepare('SELECT worker_pid FROM strict_v2_attempts').pluck().get()).toBe('bogus');
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'strict_v2_attempts__v16'").get(),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
