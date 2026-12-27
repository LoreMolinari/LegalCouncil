import type Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAppState } from '../../src/db/app-state.js';
import { eraseCase } from '../../src/db/case-erasure.js';
import { ERASURE_VACUUM_KEY } from '../../src/db/case-erasure-residue.js';
import { canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { LegacyIsolationError } from '../../src/types/legacy-isolation-error.js';
import { databaseContents, tracesOf } from '../helpers/production-case.js';
import { strictV2Fixture } from './strict-v2-fixture.js';

const open: Database.Database[] = [];
const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of open.splice(0)) db.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/**
 * Case `case` with a finished root `root` and sub-run `child`, and an unrelated finished case
 * `kept` with root `kept-run`. Both attempts are drained.
 */
function settledFixture(path = ':memory:'): Database.Database {
  const db = strictV2Fixture(path);
  open.push(db);
  db.exec(`UPDATE runs SET status = 'completed';
    UPDATE strict_v2_attempts SET state = 'draining';
    UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later';
    INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
      VALUES ('kept', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, status) VALUES ('kept-run', 'kept', 'completed');`);
  db.prepare(
    `INSERT INTO strict_v2_roots VALUES ('kept-run', 2, 'engine', 'strict_initial_launch', ?, ?, 10, 0, 1)`,
  ).run(Buffer.from('{}'), canonicalJsonSha256({}));
  db.prepare(
    `INSERT INTO strict_v2_attempts VALUES ('kept-run', 1, ?, 'identity', 'kept-nonce', 'drained', 'now', 'later')`,
  ).run(process.pid);
  return db;
}

function addFutureEvidenceTable(db: Database.Database): void {
  db.exec(`CREATE TABLE strict_v2_future_evidence (
      root_id TEXT NOT NULL REFERENCES strict_v2_roots(root_id), payload TEXT NOT NULL);
    CREATE TRIGGER strict_v2_future_evidence_no_delete BEFORE DELETE ON strict_v2_future_evidence
    BEGIN SELECT RAISE(ABORT, 'future evidence is append-only'); END;
    INSERT INTO strict_v2_future_evidence VALUES ('root', 'erase me'), ('kept-run', 'keep me');`);
}

describe('case erasure', () => {
  it('erases a finished case with its strict history and leaves other cases intact', () => {
    const db = settledFixture();
    const kept = databaseContents(db).strict_v2_roots.filter(
      (row) => (row as { root_id: string }).root_id === 'kept-run',
    );

    expect(eraseCase(db, 'case')).toBe('erased');

    expect(tracesOf(db, ['case', 'root', 'child'])).toEqual([]);
    expect(databaseContents(db).strict_v2_roots).toEqual(kept);
    expect(eraseCase(db, 'case')).toBe('not_found');
  });

  it('erases rows of a strict table added after this code and keeps its trigger in force', () => {
    const db = settledFixture();
    addFutureEvidenceTable(db);

    expect(eraseCase(db, 'case')).toBe('erased');

    expect(db.prepare('SELECT payload FROM strict_v2_future_evidence').pluck().all()).toEqual([
      'keep me',
    ]);
    expect(() => db.exec('DELETE FROM strict_v2_future_evidence')).toThrow(
      'future evidence is append-only',
    );
  });

  it('keeps the append-only triggers in force for plain deletes after an erasure', () => {
    const db = settledFixture();
    expect(eraseCase(db, 'case')).toBe('erased');

    expect(() => db.exec("DELETE FROM strict_v2_attempts WHERE root_id = 'kept-run'")).toThrow(
      'strict attempt cannot be deleted',
    );
    expect(() => db.exec("DELETE FROM strict_v2_roots WHERE root_id = 'kept-run'")).toThrow(
      'strict root cannot be deleted',
    );
    expect(() => db.exec("DELETE FROM cases WHERE id = 'kept'")).toThrow(
      'strict case cannot be deleted',
    );
  });

  it('refuses while an attempt is not terminal, even when every run looks finished', () => {
    const db = strictV2Fixture();
    open.push(db);
    db.exec("UPDATE runs SET status = 'completed'");
    const before = databaseContents(db);

    expect(eraseCase(db, 'case')).toBe('active');
    expect(databaseContents(db)).toEqual(before);
  });

  it('refuses while a run of the case is running', () => {
    const db = settledFixture();
    db.exec("UPDATE runs SET status = 'running' WHERE id = 'root'");
    const before = databaseContents(db);

    expect(eraseCase(db, 'case')).toBe('active');
    expect(databaseContents(db)).toEqual(before);
  });

  it('refuses while the caller reports a launch of one of its runs', () => {
    const db = settledFixture();
    const before = databaseContents(db);

    expect(eraseCase(db, 'case', (runIds) => runIds.includes('child'))).toBe('active');
    expect(databaseContents(db)).toEqual(before);
  });

  it('refuses while a worker holds the execution claim of its root', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-erasure-claim-'));
    directories.push(directory);
    const db = settledFixture(join(directory, 'claim.sqlite'));
    const claim = claimStrictV2Execution(db, 'root');
    const before = databaseContents(db);

    try {
      expect(eraseCase(db, 'case')).toBe('active');
      expect(databaseContents(db)).toEqual(before);
    } finally {
      claim.release();
    }
    expect(eraseCase(db, 'case')).toBe('erased');
  });

  it('refuses when strict evidence links the case to a run of another case', () => {
    const db = settledFixture();
    db.exec("INSERT INTO runs (id, case_id, status) VALUES ('stray', 'kept', 'completed')");
    db.prepare(`INSERT INTO strict_v2_checkpoints VALUES ('root', 'stray', 0, ?, ?)`).run(
      Buffer.from('{}'),
      canonicalJsonSha256({}),
    );
    const before = databaseContents(db);

    expect(() => eraseCase(db, 'case')).toThrow(LegacyIsolationError);
    expect(() => eraseCase(db, 'kept')).toThrow(LegacyIsolationError);
    expect(databaseContents(db)).toEqual(before);
  });

  it('refuses when a run of another case has its parent in the case', () => {
    const db = settledFixture();
    db.exec(`INSERT INTO runs (id, case_id, status, parent_run_id)
      VALUES ('adopted', 'kept', 'completed', 'child')`);
    db.prepare(
      `INSERT INTO cost_events (id, run_id, provider, model, cost_usd, timestamp)
       VALUES ('adopted-cost', 'adopted', 'mock', 'mock', 0.01, 'now')`,
    ).run();
    const before = databaseContents(db);

    expect(() => eraseCase(db, 'case')).toThrow(LegacyIsolationError);
    expect(databaseContents(db)).toEqual(before);
  });

  it('refuses when a strict table has no root_id to establish ownership', () => {
    const db = settledFixture();
    db.exec(
      "CREATE TABLE strict_v2_unowned (payload TEXT); INSERT INTO strict_v2_unowned VALUES ('x')",
    );
    const before = databaseContents(db);

    expect(() => eraseCase(db, 'case')).toThrow(LegacyIsolationError);
    expect(databaseContents(db)).toEqual(before);
  });

  it('refuses on a partial strict schema', () => {
    const db = settledFixture();
    db.exec('DROP TRIGGER strict_v2_attempt_no_delete');
    const before = databaseContents(db);

    expect(() => eraseCase(db, 'case')).toThrow(LegacyIsolationError);
    expect(databaseContents(db)).toEqual(before);
  });
});

describe('tables that can hold case data in the migrated schema', () => {
  const tablesWith = (db: Database.Database, columns: string[]): string[] =>
    db
      .prepare(
        `SELECT DISTINCT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) p
         WHERE m.type = 'table' AND p.name IN (SELECT value FROM json_each(?)) ORDER BY m.name`,
      )
      .pluck()
      .all(JSON.stringify(columns)) as string[];

  it('keys every strict_v2 table by root_id, the key erasure deletes by', () => {
    const db = strictV2Fixture();
    open.push(db);
    const strict = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'strict_v2_%'")
      .pluck()
      .all() as string[];
    expect(strict.length).toBeGreaterThan(0);
    expect(tablesWith(db, ['root_id']).filter((name) => name.startsWith('strict_v2_'))).toEqual(
      [...strict].sort(),
    );
  });

  it('lists the other tables keyed by case or run, so a new one is reviewed', () => {
    const db = strictV2Fixture();
    open.push(db);
    expect(
      tablesWith(db, ['case_id', 'run_id', 'parent_run_id', 'child_id']).filter(
        (name) => !name.startsWith('strict_v2_'),
      ),
    ).toEqual([
      'cost_events',
      'documents',
      'dossier',
      'insights',
      'run_outcomes',
      'runs',
      'transcripts',
    ]);
  });

  for (const state of ['unbound', 'active', 'draining']) {
    it(`erases but skips VACUUM while another case has a ${state} attempt`, () => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-erasure-'));
      directories.push(directory);
      const db = settledFixture(join(directory, 'vacuum.sqlite'));
      db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
          VALUES ('busy', 'civil', 'attore', '2025-01-01');
        INSERT INTO runs (id, case_id, status) VALUES ('busy-run', 'busy', 'completed');`);
      db.prepare(
        `INSERT INTO strict_v2_roots VALUES ('busy-run', 2, 'engine', 'strict_initial_launch', ?, ?, 10, 0, 1)`,
      ).run(Buffer.from('{}'), canonicalJsonSha256({}));
      const unbound = state === 'unbound';
      db.prepare(
        `INSERT INTO strict_v2_attempts VALUES ('busy-run', 1, ?, ?, 'busy-nonce', ?, 'now', NULL)`,
      ).run(unbound ? null : process.pid, unbound ? null : 'identity', state);
      const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);

      expect(eraseCase(db, 'case')).toBe('erased');

      expect(getAppState(db, ERASURE_VACUUM_KEY)).toBeUndefined();
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/vacuum/i);
    });
  }
});
