import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { strictV2Fixture } from './strict-v2-fixture.js';
import { updateRun, refreshHeartbeat, sumRunningCaps } from '../../src/db/runs.js';
import { eraseCase } from '../../src/db/case-erasure.js';
import { listOrphanCandidates, markOrphaned } from '../../src/db/run-recovery.js';
import { withStrictWrite } from '../../src/db/strict-integrity.js';
import { legacyWrite } from '../../src/db/legacy-write-guard.js';

let db: Database.Database;
beforeEach(() => {
  db = strictV2Fixture();
  db.exec(`UPDATE runs SET status = 'running', owner_pid = 999999, cost_cap_usd = 10 WHERE id = 'root';
    UPDATE runs SET status = 'running' WHERE id = 'child';
    INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
      VALUES ('other-case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, status) VALUES ('other', 'other-case', 'running');`);
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

describe('v2 isolation from legacy mutation and recovery', () => {
  it('protects the root and its family while leaving unrelated legacy runs writable', () => {
    const before = db.prepare('SELECT * FROM runs ORDER BY id').all();
    expect(() => updateRun(db, 'root', { status: 'errored' })).toThrow('Legacy write refused');
    expect(() => refreshHeartbeat(db, 'child')).toThrow('Legacy write refused');
    expect(eraseCase(db, 'case')).toBe('active');
    expect(db.prepare('SELECT * FROM runs ORDER BY id').all()).toEqual(before);
    expect(updateRun(db, 'other', { status: 'completed' })?.status).toBe('completed');
  });

  it('refuses prototype strict mutations before invoking their callback', () => {
    const callback = vi.fn();
    expect(() =>
      withStrictWrite(db, { rootId: 'root', epoch: 1, ownerPid: process.pid }, callback),
    ).toThrow('Prototype write refused');
    expect(callback).not.toHaveBeenCalled();
  });

  it('does not release a v2 reservation even if the observed PID is dead', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('dead'), { code: 'ESRCH' });
    });
    const candidate = listOrphanCandidates(db).find((run) => run.id === 'root')!;
    expect(markOrphaned(db, candidate, 'interrupted')).toBe(false);
    expect(sumRunningCaps(db)).toBe(10);
    expect(db.prepare("SELECT status FROM runs WHERE id='root'").pluck().get()).toBe('running');
  });

  it('fails closed on a partial v2 schema, including unrelated legacy writes', () => {
    db.exec('DROP TABLE strict_v2_resume_decisions');
    expect(() => refreshHeartbeat(db, 'other')).toThrow('Legacy write refused');
  });

  it.each([
    "UPDATE _migrations SET checksum = 'bad' WHERE version = 10",
    "INSERT OR REPLACE INTO _migrations (version, checksum) VALUES (16, 'bad')",
    'DROP TRIGGER strict_v2_attempt_no_delete',
  ])('fails closed globally on invalid versioned schema: %s', (sql) => {
    db.exec(sql);
    expect(() => refreshHeartbeat(db, 'other')).toThrow('Legacy write refused');
  });

  it('checks the schema once regardless of the number of family IDs', () => {
    for (let i = 0; i < 10; i++) {
      db.prepare(
        "INSERT INTO runs (id, case_id, parent_run_id) VALUES (?, 'other-case', 'other')",
      ).run(`other-${i}`);
    }
    const prepare = vi.spyOn(db, 'prepare');
    legacyWrite(db, ['other'], () => {
      db.prepare("UPDATE runs SET heartbeat_at = 'baseline' WHERE id = 'other'").run();
    });
    const baseline = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockClear();
    legacyWrite(db, ['other', ...Array.from({ length: 10 }, (_, i) => `other-${i}`)], () => {
      db.prepare("UPDATE runs SET heartbeat_at = 'updated' WHERE id = 'other'").run();
    });
    const queries = prepare.mock.calls.map(([sql]) => sql);
    const checks = queries.filter((sql) => sql.includes('foreign_key_check'));
    expect(checks).toHaveLength(11);
    expect(new Set(checks).size).toBe(checks.length);
    expect(queries).toEqual(
      baseline.map((sql) => sql.replace("heartbeat_at = 'baseline'", "heartbeat_at = 'updated'")),
    );
    expect(db.prepare("SELECT heartbeat_at FROM runs WHERE id = 'other'").pluck().get()).toBe(
      'updated',
    );
  });

  it('propagates unexpected database failures without invoking the writer', () => {
    const failure = new Error('unexpected I/O failure');
    vi.spyOn(db, 'prepare').mockImplementation(() => {
      throw failure;
    });
    const callback = vi.fn();
    expect(() => legacyWrite(db, ['other'], callback)).toThrow(failure);
    expect(callback).not.toHaveBeenCalled();
  });

  it('propagates I/O failures encountered during versioned schema validation', () => {
    const failure = Object.assign(new Error('disk I/O failure'), { code: 'SQLITE_IOERR' });
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (sql.includes('typeof(version)')) throw failure;
      return prepare(sql);
    });
    const callback = vi.fn();
    expect(() => legacyWrite(db, ['other'], callback)).toThrow(failure);
    expect(callback).not.toHaveBeenCalled();
  });

  it('checks every requested family, including a strict family after an unrelated one', () => {
    const callback = vi.fn();
    expect(() => legacyWrite(db, ['other', 'child'], callback)).toThrow('Legacy write refused');
    expect(callback).not.toHaveBeenCalled();
  });

  it('fails closed globally when strict evidence has broken foreign keys', () => {
    db.pragma('foreign_keys = OFF');
    db.exec(`INSERT INTO strict_v2_attempts VALUES
      ('missing-root', 1, 1, 'identity', 'nonce', 'active', 'now', NULL)`);
    db.pragma('foreign_keys = ON');
    expect(() => refreshHeartbeat(db, 'other')).toThrow('Legacy write refused');
  });
});
