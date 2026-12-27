import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FINAL_SCHEMA_SQL } from '../../src/db/final-schema.js';
import { applyMigrations } from '../../src/db/migrations.js';
import { isProtectedByStrictProtocol } from '../../src/db/run-recovery.js';
import { applyStrictSchemaV1 } from '../../src/db/strict-schema.js';
import { strictSchemaTables } from '../../src/db/strict-isolation-schema.js';
import { STRICT_V2_SCHEMA_SQL } from '../../src/db/strict-v2-schema.js';
import { canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';

function database(migrated = true): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  if (migrated) applyMigrations(db);
  else db.exec(FINAL_SCHEMA_SQL);
  db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
    VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, status, owner_pid, cost_cap_usd)
    VALUES ('root', 'case', 'running', 999999, 5);
    INSERT INTO runs (id, case_id, parent_run_id, status)
    VALUES ('child', 'case', 'root', 'running')`);
  return db;
}

function removeV2(db: Database.Database): void {
  db.pragma('foreign_keys = OFF');
  for (const { name } of strictSchemaTables(STRICT_V2_SCHEMA_SQL).reverse()) {
    db.exec(`DROP TABLE ${name}`);
  }
  db.pragma('foreign_keys = ON');
}

function expectRecoveryBlocked(db: Database.Database): void {
  const before = db.prepare('SELECT * FROM runs ORDER BY id').all();
  expect(isProtectedByStrictProtocol(db, 'root')).toBe(true);
  expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
  expect(db.prepare('SELECT * FROM runs ORDER BY id').all()).toEqual(before);
}

afterEach(() => vi.restoreAllMocks());

describe('strict recovery diagnostic', () => {
  it.each([false, true])(
    'permits legacy recovery without strict evidence (migrated=%s)',
    (migrated) => {
      const db = database(migrated);
      try {
        vi.spyOn(process, 'kill').mockImplementation(() => {
          throw Object.assign(new Error('dead'), { code: 'ESRCH' });
        });
        expect(isProtectedByStrictProtocol(db, 'root')).toBe(false);
        expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(1);
        expect(db.prepare('SELECT status FROM runs ORDER BY id').pluck().all()).toEqual([
          'errored',
          'errored',
        ]);
      } finally {
        db.close();
      }
    },
  );

  it('detects v2 evidence without the unregistered prototype schema', () => {
    const db = database();
    try {
      db.prepare(
        "INSERT INTO strict_v2_roots VALUES ('root', 2, 'engine', 'strict_initial_launch', ?, ?, 5, 0, 1)",
      ).run(Buffer.from('{}'), canonicalJsonSha256({}));
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('dead'), { code: 'ESRCH' });
      });
      expectRecoveryBlocked(db);
    } finally {
      db.close();
    }
  });

  it('detects prototype evidence linked to a child, not only root rows', () => {
    const db = database();
    try {
      db.transaction(() => applyStrictSchemaV1(db)).immediate();
      db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run(
        'child',
        '{}',
        'a'.repeat(64),
      );
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('dead'), { code: 'ESRCH' });
      });
      expectRecoveryBlocked(db);
    } finally {
      db.close();
    }
  });

  it('cannot distinguish total v2 schema and marker loss from a pre-v10 database', () => {
    const db = database();
    try {
      removeV2(db);
      db.exec('DELETE FROM _migrations WHERE version >= 10');
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('dead'), { code: 'ESRCH' });
      });
      expect(isProtectedByStrictProtocol(db, 'root')).toBe(false);
      expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(1);
    } finally {
      db.close();
    }
  });

  it.each(['partial v2', 'malformed v2', 'missing v2', 'later marker', 'partial prototype'])(
    'blocks production recovery for %s',
    (damage) => {
      const db = database();
      try {
        if (damage === 'partial v2') db.exec('DROP TABLE strict_v2_resume_decisions');
        if (damage === 'malformed v2') {
          db.exec(
            'DROP TABLE strict_v2_resume_decisions; CREATE TABLE strict_v2_resume_decisions (wrong TEXT)',
          );
        }
        if (damage === 'missing v2' || damage === 'later marker') removeV2(db);
        if (damage === 'later marker') {
          db.exec('DELETE FROM _migrations WHERE version = 10');
        }
        if (damage === 'partial prototype') db.exec('CREATE TABLE strict_attempts (root_id TEXT)');
        vi.spyOn(process, 'kill').mockImplementation(() => {
          throw Object.assign(new Error('dead'), { code: 'ESRCH' });
        });
        expectRecoveryBlocked(db);
      } finally {
        db.close();
      }
    },
  );
});
