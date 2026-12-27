import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { applyStrictSchemaV1 } from '../../src/db/strict-schema.js';
import { applyDurableSchema } from '../../src/db/durable-schema.js';
import { listOrphanCandidates, markOrphaned } from '../../src/db/run-recovery.js';
import {
  markDurableOrphaned,
  observeDurableRecovery,
} from '../../src/db/legacy-durable-recovery.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';

function setup(db: Database.Database): void {
  db.pragma('foreign_keys = ON');
  applyMigrations(db);
  db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
    VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, status, owner_pid, heartbeat_at, cost_cap_usd)
    VALUES ('root', 'case', 'running', 999999, 'old', 5);
    INSERT INTO runs (id, case_id, parent_run_id, status)
    VALUES ('child', 'case', 'root', 'running')`);
}
function strictSchema(db: Database.Database): void {
  db.transaction(() => applyStrictSchemaV1(db)).immediate();
}
function strictRoot(db: Database.Database): void {
  db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run('root', '{}', 'a'.repeat(64));
  db.exec("INSERT INTO strict_attempts VALUES ('root', 1, 999999, 'active', 'start', NULL)");
  db.prepare('INSERT INTO strict_checkpoints VALUES (?, ?, 1, 1, ?, ?)').run(
    'child',
    'root',
    '{}',
    'b'.repeat(64),
  );
}
function durableRoot(db: Database.Database): void {
  db.exec("INSERT INTO durable_roots VALUES ('root', '{}', 0, 1, 'owner', 999999, 0)");
}
function killResult(code: string): void {
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error(code), { code });
  });
}
function recover(db: Database.Database): number {
  return recoverOrphanedRuns(db, new LaunchRegistry());
}

describe('strict isolation from legacy recovery', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    setup(db);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it('recovers legacy roots with no strict schema and when the strict schema has no records', () => {
    killResult('ESRCH');
    expect(recover(db)).toBe(1);
    expect(db.prepare('SELECT status FROM runs ORDER BY id').pluck().all()).toEqual([
      'errored',
      'errored',
    ]);
    db.exec("UPDATE runs SET status = 'running'");
    strictSchema(db);
    expect(recover(db)).toBe(1);
  });

  it.each([false, true])(
    'never recovers a strict root, including with a durable claim (%s)',
    (durable) => {
      strictSchema(db);
      strictRoot(db);
      if (durable) {
        applyDurableSchema(db);
        durableRoot(db);
      }
      const runs = db.prepare('SELECT * FROM runs ORDER BY id').all();
      const attempts = db.prepare('SELECT * FROM strict_attempts').all();
      const checkpoints = db.prepare('SELECT * FROM strict_checkpoints').all();
      killResult('ESRCH');
      expect(recover(db)).toBe(0);
      expect(db.prepare('SELECT * FROM runs ORDER BY id').all()).toEqual(runs);
      expect(db.prepare('SELECT * FROM strict_attempts').all()).toEqual(attempts);
      expect(db.prepare('SELECT * FROM strict_checkpoints').all()).toEqual(checkpoints);
      if (durable) expect(db.prepare('SELECT quiesced FROM durable_roots').pluck().get()).toBe(0);
    },
  );

  it('rechecks strict records after both legacy and durable observations', () => {
    strictSchema(db);
    applyDurableSchema(db);
    const legacy = listOrphanCandidates(db)[0];
    durableRoot(db);
    const durable = observeDurableRecovery(db, 'root')!;
    strictRoot(db);
    killResult('ESRCH');
    expect(markOrphaned(db, legacy, 'interrupted')).toBe(false);
    expect(markDurableOrphaned(db, durable, 'interrupted')).toBe(false);
    expect(db.prepare('SELECT status FROM runs ORDER BY id').pluck().all()).toEqual([
      'running',
      'running',
    ]);
    expect(db.prepare('SELECT quiesced FROM durable_roots').pluck().get()).toBe(0);
  });

  it('fails closed if a child checkpoint references a different strict root', () => {
    strictSchema(db);
    db.exec("INSERT INTO runs (id, case_id, status) VALUES ('other', 'case', 'errored')");
    db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run('other', '{}', 'a'.repeat(64));
    db.prepare('INSERT INTO strict_checkpoints VALUES (?, ?, 1, 1, ?, ?)').run(
      'child',
      'other',
      '{}',
      'b'.repeat(64),
    );
    killResult('ESRCH');
    expect(recover(db)).toBe(0);
    expect(db.prepare("SELECT status FROM runs WHERE id='root'").pluck().get()).toBe('running');
    expect(db.prepare("SELECT status FROM runs WHERE id='child'").pluck().get()).toBe('running');
  });

  it.each(['live', 'EPERM', 'EIO', 'missing'])(
    'retains the legacy reservation for %s owner',
    (kind) => {
      if (kind === 'missing') db.exec("UPDATE runs SET owner_pid = NULL WHERE id = 'root'");
      else if (kind === 'live')
        db.exec(`UPDATE runs SET owner_pid = ${process.pid} WHERE id = 'root'`);
      else killResult(kind);
      const candidate = listOrphanCandidates(db)[0];
      expect(markOrphaned(db, candidate, 'interrupted')).toBe(false);
      expect(recover(db)).toBe(0);
    },
  );

  it('rechecks legacy liveness after the service observation and preserves the cap', () => {
    const kill = vi.spyOn(process, 'kill');
    kill.mockImplementationOnce(() => {
      throw Object.assign(new Error('dead'), { code: 'ESRCH' });
    });
    kill.mockReturnValue(true);
    expect(recover(db)).toBe(0);
    expect(kill).toHaveBeenCalledTimes(2);
    expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id='root'").get()).toEqual({
      status: 'running',
      cost_cap_usd: 5,
    });
  });

  it('rejects changed observations, child candidates, and caller-owned transactions', () => {
    killResult('ESRCH');
    const candidate = listOrphanCandidates(db)[0];
    db.exec("UPDATE runs SET heartbeat_at = 'new' WHERE id = 'root'");
    expect(markOrphaned(db, candidate, 'interrupted')).toBe(false);
    db.exec("UPDATE runs SET owner_pid = 999999, heartbeat_at = 'old' WHERE id = 'child'");
    expect(markOrphaned(db, { ...candidate, id: 'child' }, 'interrupted')).toBe(false);
    db.transaction(() =>
      expect(markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toBe(false),
    ).immediate();
  });

  it('rolls back root recovery if the child update fails', () => {
    killResult('ESRCH');
    db.exec(
      "CREATE TRIGGER block_child BEFORE UPDATE ON runs WHEN OLD.id='child' BEGIN SELECT RAISE(ABORT, 'blocked'); END",
    );
    expect(() => markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toThrow('blocked');
    expect(db.prepare('SELECT status FROM runs ORDER BY id').pluck().all()).toEqual([
      'running',
      'running',
    ]);
  });
});

describe('strict isolation with two file-backed connections', () => {
  it.each([false, true])(
    'rechecks a newly linked deep strict family after observation (durable=%s)',
    (durable) => {
      const dir = mkdtempSync(join(tmpdir(), 'strict-recovery-linked-'));
      const db = new Database(join(dir, 'test.sqlite'));
      const other = new Database(join(dir, 'test.sqlite'), { timeout: 0 });
      try {
        setup(db);
        strictSchema(db);
        if (durable) {
          applyDurableSchema(db);
          durableRoot(db);
        }
        db.exec(
          "INSERT INTO runs (id, case_id, parent_run_id, status) VALUES ('deep', 'case', 'child', 'running')",
        );
        const candidate = listOrphanCandidates(db)[0];
        const observed = durable ? observeDurableRecovery(db, 'root') : null;
        other.pragma('foreign_keys = ON');
        other
          .prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)')
          .run('deep', '{}', 'a'.repeat(64));
        const before = db.prepare('SELECT * FROM runs ORDER BY id').all();
        killResult('ESRCH');
        if (durable) {
          expect(observed).not.toBeNull();
          expect(markDurableOrphaned(db, observed!, 'interrupted')).toBe(false);
          expect(db.prepare('SELECT quiesced FROM durable_roots').pluck().get()).toBe(0);
        } else expect(markOrphaned(db, candidate, 'interrupted')).toBe(false);
        expect(db.prepare('SELECT * FROM runs ORDER BY id').all()).toEqual(before);
      } finally {
        vi.restoreAllMocks();
        other.close();
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    'holds the write lock against linking a strict family through an outcome (durable=%s)',
    (durable) => {
      const dir = mkdtempSync(join(tmpdir(), 'strict-recovery-outcome-lock-'));
      const db = new Database(join(dir, 'test.sqlite'));
      const other = new Database(join(dir, 'test.sqlite'), { timeout: 0 });
      try {
        setup(db);
        strictSchema(db);
        if (durable) {
          applyDurableSchema(db);
          durableRoot(db);
        }
        db.exec("INSERT INTO runs (id, case_id, status) VALUES ('other', 'case', 'running')");
        db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run(
          'other',
          '{}',
          'a'.repeat(64),
        );
        const candidate = listOrphanCandidates(db).find((row) => row.id === 'root')!;
        const observed = durable ? observeDurableRecovery(db, 'root') : null;
        let blocked = false;
        vi.spyOn(process, 'kill').mockImplementation(() => {
          try {
            other.exec("INSERT INTO run_outcomes (id, run_id) VALUES ('other', 'child')");
          } catch (error) {
            blocked = error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY';
          }
          throw Object.assign(new Error('dead'), { code: 'ESRCH' });
        });
        if (durable) {
          expect(observed).not.toBeNull();
          expect(markDurableOrphaned(db, observed!, 'interrupted')).toBe(true);
        } else expect(markOrphaned(db, candidate, 'interrupted')).toBe(true);
        expect(blocked).toBe(true);
        expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(0);
        expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
          'errored',
        );
      } finally {
        vi.restoreAllMocks();
        other.close();
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('excludes a competing strict claim until legacy recovery commits', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-recovery-'));
    const db = new Database(join(dir, 'test.sqlite'));
    const other = new Database(join(dir, 'test.sqlite'), { timeout: 0 });
    try {
      setup(db);
      strictSchema(db);
      other.pragma('foreign_keys = ON');
      let blocked = false;
      vi.spyOn(process, 'kill').mockImplementation(() => {
        try {
          other
            .prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)')
            .run('root', '{}', 'a'.repeat(64));
        } catch (error) {
          blocked = error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY';
        }
        throw Object.assign(new Error('dead'), { code: 'ESRCH' });
      });
      expect(markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toBe(true);
      expect(blocked).toBe(true);
      expect(other.prepare("SELECT status FROM runs WHERE id='root'").pluck().get()).toBe(
        'errored',
      );
    } finally {
      vi.restoreAllMocks();
      other.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
