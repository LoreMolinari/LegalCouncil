import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { applyDurableSchema } from '../../src/db/durable-schema.js';
import { eraseCase } from '../../src/db/case-erasure.js';
import { hasRunningRun } from '../../src/db/runs.js';
import { reopenCaseDossier } from '../../src/services/dossier.js';
import {
  markDurableOrphaned,
  observeDurableRecovery,
} from '../../src/db/legacy-durable-recovery.js';
import { listOrphanCandidates, markOrphaned } from '../../src/db/run-recovery.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { recoverOrphanedRuns, retainedReservations } from '../../src/services/run-recovery.js';

const dead = () =>
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('dead'), { code: 'ESRCH' });
  });

function setup(db: Database.Database, durable = true) {
  db.pragma('foreign_keys = ON');
  applyMigrations(db);
  if (durable) applyDurableSchema(db);
  db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
    VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, status)
    VALUES ('root', 'case', 'p', '1', 2, 'pending')`);
}

function start(db: Database.Database) {
  db.exec(`UPDATE runs SET status='running', owner_pid=999999, cost_cap_usd=5 WHERE id='root';
    INSERT INTO runs (id, case_id, parent_run_id, status) VALUES
      ('c1', 'case', 'root', 'completed'), ('c2', 'case', 'root', 'running');
    INSERT INTO durable_roots VALUES ('root', '{"legacy":true}', 0, 1, 'old', 999999, 0);
    INSERT INTO durable_children VALUES
      ('c1', 'root', '{"completed":true}', '{"outcome":"retained"}'),
      ('c2', 'root', '{"pendingTurn":{"state":"dispatched"}}', NULL);
    INSERT INTO run_outcomes (id, run_id) VALUES ('c1', 'root')`);
}

function recover(db: Database.Database) {
  return recoverOrphanedRuns(db, new LaunchRegistry());
}

describe('durable-aware recovery', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it('keeps legacy behavior when the prototype table is absent or has no matching root', () => {
    setup(db, false);
    db.exec(`UPDATE runs SET status='running', owner_pid=999999 WHERE id='root';
      INSERT INTO runs (id, case_id, parent_run_id, status)
      VALUES ('child', 'case', 'root', 'stopped')`);
    dead();
    expect(recover(db)).toBe(1);
    expect(db.prepare("SELECT status FROM runs WHERE id='child'").pluck().get()).toBe('errored');
    applyDurableSchema(db);
    db.exec("UPDATE runs SET status='running' WHERE id='root'");
    expect(recover(db)).toBe(1);
  });

  it('retains a legacy reservation when the liveness probe throws an unclassified value', () => {
    setup(db, false);
    db.exec("UPDATE runs SET status='running', owner_pid=999999, cost_cap_usd=5 WHERE id='root'");
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw null;
    });
    expect(recover(db)).toBe(0);
    expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id='root'").get()).toEqual({
      status: 'running',
      cost_cap_usd: 5,
    });
  });

  it('quiesces the claim while preserving children, outcome and dispatched evidence', () => {
    setup(db);
    start(db);
    const children = db.prepare("SELECT * FROM runs WHERE parent_run_id='root' ORDER BY id").all();
    const checkpoints = db.prepare('SELECT * FROM durable_children ORDER BY child_run_id').all();
    const outcomes = db.prepare('SELECT * FROM run_outcomes').all();
    dead();
    expect(recover(db)).toBe(1);
    expect(db.prepare("SELECT status FROM runs WHERE id='root'").pluck().get()).toBe('errored');
    expect(db.prepare("SELECT * FROM runs WHERE parent_run_id='root' ORDER BY id").all()).toEqual(
      children,
    );
    expect(db.prepare('SELECT * FROM durable_children ORDER BY child_run_id').all()).toEqual(
      checkpoints,
    );
    expect(db.prepare('SELECT * FROM run_outcomes').all()).toEqual(outcomes);
    expect(db.prepare('SELECT epoch, quiesced FROM durable_roots').get()).toEqual({
      epoch: 1,
      quiesced: 1,
    });
    expect(recover(db)).toBe(0);
  });

  it('rolls back recovery status if the quiescence fence cannot be written', () => {
    setup(db);
    start(db);
    dead();
    db.exec(
      "CREATE TRIGGER reject_quiescence BEFORE UPDATE OF quiesced ON durable_roots BEGIN SELECT RAISE(ABORT, 'blocked'); END",
    );
    expect(() =>
      markDurableOrphaned(db, observeDurableRecovery(db, 'root')!, 'interrupted'),
    ).toThrow('blocked');
    expect(db.prepare("SELECT status FROM runs WHERE id='root'").pluck().get()).toBe('running');
    expect(db.prepare('SELECT quiesced FROM durable_roots').pluck().get()).toBe(0);
  });

  it.each(['stopped', 'stopped_at_cap', 'errored'])('preserves a %s child row', (status) => {
    setup(db);
    start(db);
    db.prepare(
      "UPDATE runs SET status=?, error_message='child error', completed_at='2026-01-01' WHERE id='c2'",
    ).run(status);
    const before = db.prepare("SELECT * FROM runs WHERE id='c2'").get();
    dead();
    expect(recover(db)).toBe(1);
    expect(db.prepare("SELECT * FROM runs WHERE id='c2'").get()).toEqual(before);
  });

  it.each(['live', 'EPERM', 'EIO'])('retains the reservation for a %s owner', (kind) => {
    setup(db);
    start(db);
    db.exec("UPDATE runs SET heartbeat_at='2000-01-01' WHERE id='root'");
    vi.spyOn(process, 'kill').mockImplementation(() => {
      if (kind === 'live') return true;
      throw Object.assign(new Error(kind), { code: kind });
    });
    expect(recover(db)).toBe(0);
    expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id='root'").get()).toEqual({
      status: 'running',
      cost_cap_usd: 5,
    });
  });

  it('fails closed on missing or mismatched owners and registered launches', () => {
    setup(db);
    start(db);
    dead();
    const registry = new LaunchRegistry();
    registry.register('root', { stopGracefully() {}, done: new Promise(() => {}) });
    expect(recoverOrphanedRuns(db, registry)).toBe(0);
    db.exec("UPDATE durable_roots SET owner_pid=NULL WHERE root_run_id='root'");
    expect(recover(db)).toBe(0);
    db.exec("UPDATE durable_roots SET owner_pid=1 WHERE root_run_id='root'");
    expect(recover(db)).toBe(0);
    db.exec("UPDATE durable_roots SET owner_pid=999999, owner_id=NULL WHERE root_run_id='root'");
    expect(recover(db)).toBe(0);
    db.exec("UPDATE runs SET owner_pid=NULL WHERE id='root'");
    expect(recover(db)).toBe(0);
  });

  it.each(['epoch', 'owner_id', 'owner_pid', 'heartbeat_at', 'quiesced'])(
    'refuses a changed observed %s',
    (field) => {
      setup(db);
      start(db);
      const observed = observeDurableRecovery(db, 'root');
      expect(observed).not.toBeNull();
      if (field === 'heartbeat_at') db.exec("UPDATE runs SET heartbeat_at='new' WHERE id='root'");
      else
        db.prepare(`UPDATE durable_roots SET ${field} = ? WHERE root_run_id='root'`).run(
          field === 'owner_id' ? 'other' : field === 'epoch' ? 2 : field === 'quiesced' ? 1 : 42,
        );
      dead();
      expect(markDurableOrphaned(db, observed!, 'interrupted')).toBe(false);
      expect(db.prepare("SELECT status FROM runs WHERE id='root'").pluck().get()).toBe('running');
    },
  );

  it('does not use the legacy child update when a durable record appears after observation', () => {
    setup(db);
    db.exec("UPDATE runs SET status='running', owner_pid=999999 WHERE id='root'");
    const candidate = listOrphanCandidates(db)[0];
    db.exec("INSERT INTO durable_roots VALUES ('root', '{}', 0, 1, 'old', 999999, 0)");
    expect(markOrphaned(db, candidate, 'interrupted')).toBe(false);
  });

  it('holds the write lock during recovery and rejects stale observations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'durable-recovery-'));
    const first = new Database(join(dir, 'db'));
    const second = new Database(join(dir, 'db'), { timeout: 0 });
    try {
      setup(first);
      start(first);
      const stale = observeDurableRecovery(second, 'root')!;
      let blocked = false;
      vi.spyOn(process, 'kill').mockImplementation(() => {
        try {
          second.exec("UPDATE durable_roots SET owner_id='competitor' WHERE root_run_id='root'");
        } catch (error) {
          blocked = error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY';
        }
        throw Object.assign(new Error('dead'), { code: 'ESRCH' });
      });
      expect(recover(first)).toBe(1);
      expect(blocked).toBe(true);
      expect(markDurableOrphaned(second, stale, 'interrupted')).toBe(false);
      expect(second.prepare("SELECT status FROM runs WHERE id='root'").pluck().get()).toBe(
        'errored',
      );
    } finally {
      second.close();
      first.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('erases a recovered case without touching the children it preserved', () => {
    setup(db);
    start(db);
    dead();
    expect(recover(db)).toBe(1);
    const childStatus = () => db.prepare("SELECT status FROM runs WHERE id = 'c2'").pluck().get();
    expect(childStatus()).toBe('running');

    // Not while the claim is still active, or while the root itself runs.
    db.exec('UPDATE durable_roots SET quiesced = 0');
    expect(eraseCase(db, 'case')).toBe('active');
    db.exec(
      "UPDATE durable_roots SET quiesced = 1; UPDATE runs SET status = 'running' WHERE id = 'root'",
    );
    expect(eraseCase(db, 'case')).toBe('active');
    db.exec("UPDATE runs SET status = 'errored' WHERE id = 'root'");
    expect(childStatus()).toBe('running');

    expect(eraseCase(db, 'case')).toBe('erased');
    expect(db.prepare("SELECT COUNT(*) FROM runs WHERE case_id = 'case'").pluck().get()).toBe(0);
  });

  it('does not count the children it preserved as running simulations of the case', () => {
    setup(db);
    start(db);
    expect(hasRunningRun(db, 'case')).toBe(true);
    db.exec("INSERT INTO dossier (id, case_id, finalized) VALUES ('d', 'case', 1)");
    expect(() => reopenCaseDossier(db, 'case')).toThrow(/is running/);
    dead();
    expect(recover(db)).toBe(1);
    expect(hasRunningRun(db, 'case')).toBe(false);
    expect(reopenCaseDossier(db, 'case').finalized).toBe(false);
  });

  it('still refuses a running child whose root has no durable record', () => {
    setup(db);
    db.exec(`UPDATE runs SET status = 'errored' WHERE id = 'root';
      INSERT INTO runs (id, case_id, parent_run_id, status) VALUES ('c2', 'case', 'root', 'running')`);
    expect(eraseCase(db, 'case')).toBe('active');
  });

  it('names the runs whose reservation outlived their owner, without changing them', () => {
    setup(db);
    start(db);
    // A claim that names another owner cannot be proved dead, so recovery keeps the cap.
    db.exec('UPDATE durable_roots SET owner_pid = 1');
    db.exec(`INSERT INTO runs (id, case_id, status, owner_pid, cost_cap_usd)
      VALUES ('other', 'case', 'running', 999998, 3)`);
    db.exec("INSERT INTO durable_roots VALUES ('other', '{}', 0, 1, 'old', 1, 0)");
    const before = db.prepare('SELECT * FROM runs ORDER BY id').all();
    dead();
    expect(recover(db)).toBe(0);
    const registry = new LaunchRegistry();
    expect(retainedReservations(db, registry)).toEqual([
      { run_id: 'other', cost_cap_usd: 3 },
      { run_id: 'root', cost_cap_usd: 5 },
    ]);
    vi.spyOn(registry, 'has').mockImplementation((id) => id === 'other');
    expect(retainedReservations(db, registry)).toEqual([{ run_id: 'root', cost_cap_usd: 5 }]);
    vi.mocked(process.kill).mockImplementation(() => true);
    expect(retainedReservations(db, new LaunchRegistry())).toEqual([]);
    expect(db.prepare('SELECT * FROM runs ORDER BY id').all()).toEqual(before);
  });
});
