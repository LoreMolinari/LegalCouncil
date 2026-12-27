import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { applyStrictSchemaV1 } from '../../src/db/strict-schema.js';
import { listOrphanCandidates, markOrphaned } from '../../src/db/run-recovery.js';
import { applyDurableSchema } from '../../src/db/durable-schema.js';
import {
  markDurableOrphaned,
  observeDurableRecovery,
} from '../../src/db/legacy-durable-recovery.js';

function database(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db);
  db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
    VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, status, owner_pid, cost_cap_usd)
    VALUES ('root', 'case', 'running', 999999, 5);
    INSERT INTO runs (id, case_id, parent_run_id, status)
    VALUES ('child', 'case', 'root', 'running')`);
  return db;
}

afterEach(() => vi.restoreAllMocks());

describe('legacy recovery with malformed strict records', () => {
  it('retains all reservations when only part of the strict schema exists', () => {
    const db = database();
    try {
      db.exec('CREATE TABLE strict_attempts (root_id TEXT)');
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error(), { code: 'ESRCH' });
      });
      expect(markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toBe(false);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
    } finally {
      db.close();
    }
  });

  it('recovers an unrelated legacy family with the strict schema installed', () => {
    const db = database();
    try {
      db.transaction(() => applyStrictSchemaV1(db)).immediate();
      db.exec("INSERT INTO runs (id, case_id, status) VALUES ('other', 'case', 'completed')");
      db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run(
        'other',
        '{}',
        'a'.repeat(64),
      );
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error(), { code: 'ESRCH' });
      });
      expect(markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toBe(true);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('errored');
      expect(db.prepare("SELECT status FROM runs WHERE id = 'other'").pluck().get()).toBe(
        'completed',
      );
    } finally {
      db.close();
    }
  });

  it('retains the reservation when the installed strict schema is malformed', () => {
    const db = database();
    try {
      db.transaction(() => applyStrictSchemaV1(db)).immediate();
      db.exec(
        'DROP TABLE strict_resume_requests; CREATE TABLE strict_resume_requests (wrong_column TEXT)',
      );
      const before = db.prepare('SELECT * FROM runs ORDER BY id').all();
      expect(markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toBe(false);
      expect(db.prepare('SELECT * FROM runs ORDER BY id').all()).toEqual(before);
    } finally {
      db.close();
    }
  });

  it.each(['strict_attempts', 'strict_resume_requests', 'strict_calls', 'strict_checkpoints'])(
    'retains a root if an orphaned %s record references it',
    (table) => {
      const db = database();
      try {
        db.transaction(() => applyStrictSchemaV1(db)).immediate();
        db.pragma('foreign_keys = OFF');
        if (table === 'strict_attempts')
          db.exec("INSERT INTO strict_attempts VALUES ('root', 1, 999999, 'active', 'now', NULL)");
        if (table === 'strict_resume_requests')
          db.prepare(
            "INSERT INTO strict_resume_requests VALUES ('root', 'request', ?, 1, 'now')",
          ).run('a'.repeat(64));
        if (table === 'strict_calls')
          db.exec(
            "INSERT INTO strict_calls VALUES ('call', 'elsewhere', 1, 'child', 1, 0, 'dispatched')",
          );
        if (table === 'strict_checkpoints')
          db.prepare(
            "INSERT INTO strict_checkpoints VALUES ('child', 'elsewhere', 1, 1, '{}', ?)",
          ).run('a'.repeat(64));
        vi.spyOn(process, 'kill').mockImplementation(() => {
          throw Object.assign(new Error(), { code: 'ESRCH' });
        });
        expect(markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toBe(false);
        expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual(
          { status: 'running', cost_cap_usd: 5 },
        );
      } finally {
        db.close();
      }
    },
  );

  it.each([
    'strict_runs',
    'strict_attempts',
    'strict_resume_requests',
    'strict_calls',
    'strict_checkpoints',
  ])('retains a root for a malformed multi-level family referenced by %s', (table) => {
    const db = database();
    try {
      db.transaction(() => applyStrictSchemaV1(db)).immediate();
      db.pragma('foreign_keys = OFF');
      db.exec(`INSERT INTO runs (id, case_id, parent_run_id, status) VALUES
          ('grandchild', 'case', 'child', 'running'),
          ('great-grandchild', 'case', 'grandchild', 'running')`);
      if (table === 'strict_runs')
        db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run(
          'great-grandchild',
          '{}',
          'a'.repeat(64),
        );
      if (table === 'strict_attempts')
        db.exec(
          "INSERT INTO strict_attempts VALUES ('great-grandchild', 1, 999999, 'active', 'now', NULL)",
        );
      if (table === 'strict_resume_requests')
        db.prepare(
          "INSERT INTO strict_resume_requests VALUES ('great-grandchild', 'req', ?, 1, 'now')",
        ).run('a'.repeat(64));
      if (table === 'strict_calls')
        db.exec(
          "INSERT INTO strict_calls VALUES ('call', 'missing', 1, 'great-grandchild', 1, 0, 'dispatched')",
        );
      if (table === 'strict_checkpoints')
        db.prepare(
          "INSERT INTO strict_checkpoints VALUES ('great-grandchild', 'missing', 1, 1, '{}', ?)",
        ).run('a'.repeat(64));
      const before = db.prepare('SELECT * FROM runs ORDER BY id').all();
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error(), { code: 'ESRCH' });
      });
      expect(markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toBe(false);
      expect(db.prepare('SELECT * FROM runs ORDER BY id').all()).toEqual(before);
    } finally {
      db.close();
    }
  });

  it.each([false, true])(
    'retains legacy and durable recovery for outcome-linked malformed families (durable=%s)',
    (durable) => {
      const db = database();
      try {
        db.transaction(() => applyStrictSchemaV1(db)).immediate();
        db.pragma('foreign_keys = OFF');
        // The path traverses a virtual outcome ID, then a reversed outcome link,
        // and then two descendants. The second outcome also forms a cycle.
        db.exec(`INSERT INTO runs (id, case_id, status, parent_run_id) VALUES
          ('other', 'case', 'errored', NULL),
          ('other-child', 'case', 'running', 'other'),
          ('deep', 'case', 'running', 'other-child');
          INSERT INTO run_outcomes (id, run_id) VALUES
          ('bridge', 'child'), ('other', 'bridge'), ('child', 'other');`);
        db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run(
          'deep',
          '{}',
          'a'.repeat(64),
        );
        if (durable) {
          applyDurableSchema(db);
          db.exec("INSERT INTO durable_roots VALUES ('root', '{}', 0, 1, 'owner', 999999, 0)");
        }
        const before = db.prepare('SELECT * FROM runs ORDER BY id').all();
        const candidate = listOrphanCandidates(db)[0];
        vi.spyOn(process, 'kill').mockImplementation(() => {
          throw Object.assign(new Error(), { code: 'ESRCH' });
        });
        if (durable) {
          const observed = observeDurableRecovery(db, 'root');
          expect(observed).not.toBeNull();
          expect(markDurableOrphaned(db, observed!, 'interrupted')).toBe(false);
          expect(db.prepare('SELECT quiesced FROM durable_roots').pluck().get()).toBe(0);
        } else {
          expect(markOrphaned(db, candidate, 'interrupted')).toBe(false);
        }
        expect(db.prepare('SELECT * FROM runs ORDER BY id').all()).toEqual(before);
      } finally {
        db.close();
      }
    },
  );

  it('recovers a legacy reservation only after its real owner exits', async () => {
    const db = database();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    try {
      await once(child, 'spawn');
      db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(child.pid);
      expect(markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toBe(false);
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
      expect(markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toBe(true);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('errored');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
      db.close();
    }
  });

  it('retains a strict reservation for a real live owner and after that owner exits', async () => {
    const db = database();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    try {
      await once(child, 'spawn');
      expect(child.pid).toBeGreaterThan(0);
      db.transaction(() => applyStrictSchemaV1(db)).immediate();
      db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(child.pid);
      db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run(
        'root',
        '{}',
        'a'.repeat(64),
      );
      db.prepare("INSERT INTO strict_attempts VALUES ('root', 1, ?, 'active', 'now', NULL)").run(
        child.pid,
      );
      expect(markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toBe(false);
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
      expect(markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toBe(false);
      expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual({
        status: 'running',
        cost_cap_usd: 5,
      });
      expect(db.prepare('SELECT state FROM strict_attempts').pluck().get()).toBe('active');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
      db.close();
    }
  });

  it('retains reservations when a receipt cannot be associated with a call', () => {
    const db = database();
    try {
      db.transaction(() => applyStrictSchemaV1(db)).immediate();
      db.pragma('foreign_keys = OFF');
      const hash = 'a'.repeat(64);
      db.prepare(
        "INSERT INTO strict_call_receipts VALUES ('missing', 'dispatch', '{}', ?, '{}', ?, 'null', ?, 'null', ?, NULL)",
      ).run(hash, hash, hash, hash);
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error(), { code: 'ESRCH' });
      });
      expect(markOrphaned(db, listOrphanCandidates(db)[0], 'interrupted')).toBe(false);
    } finally {
      db.close();
    }
  });
});
