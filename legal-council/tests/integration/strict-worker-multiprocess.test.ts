/**
 * File-backed multiprocess crash and race tests for the strict worker protocol.
 *
 * These tests exercise:
 * 1. Process binding: a worker whose PID is dead cannot dispatch
 * 2. Race conditions: two workers competing for the same lease
 * 3. Crash during dispatch: the other worker sees the persisted dispatch
 * 4. A killed worker's strict reservation remains protected from legacy recovery
 * 5. Legacy writer exclusion: legacy writes fail when strict records exist
 *
 * These use real file-backed SQLite databases (WAL mode, synchronous FULL).
 * A separate process is killed inside or after an actor dispatch transaction.
 *
 * Production gated: strict workers are experimental and not wired into launch.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { markOrphaned, listOrphanCandidates } from '../../src/db/run-recovery.js';
import { createStrictActors } from '../../src/db/strict-actors.js';
import { assertLegacyWritable } from '../../src/db/legacy-write-guard.js';
import { LegacyIsolationError } from '../../src/types/legacy-isolation-error.js';
import { ownerPidIsProvablyDead } from '../../src/db/process-liveness.js';
import { hasStrictRecoveryRecords } from '../../src/db/strict-v2-legacy-isolation.js';
import { applyMigrations } from '../../src/db/migrations.js';
import { applyStrictSchemaV1 } from '../../src/db/strict-schema.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-integrity.js';
import type { Write } from '../../src/types/run-store.js';
import type { StrictActorValidator } from '../../src/db/strict-actors-view.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const workerPath = fileURLToPath(new URL('./strict-crash-worker.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);

/** Minimal snapshot and checkpoint for seeded databases. */
function seedDatabase(
  path: string,
  ownerPid: number,
  runId = 'root',
  childId = 'child',
): Database.Database {
  const db = new Database(path);
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('recursive_triggers = ON');
  applyMigrations(db);
  db.transaction(() => applyStrictSchemaV1(db))();

  const snapshot = {
    version: 1,
    root: { id: runId, case_id: 'case', cost_cap_usd: 10 },
    children: [{ id: childId, case_id: 'case' }],
    provider: { provider: 'openai', model: 'model' },
  };
  const checkpoint = {
    version: 1,
    childId,
    revision: 1,
    machine: {
      status: 'running',
      position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
      turnResults: {},
      phaseSummary: [],
      error: null,
      turnsTaken: 1,
    },
    terminal: null,
    openTurn: {
      ordinal: 1,
      phaseId: 'phase',
      turn: { actor: ['lawyer', 'judge'], act: 'plea' },
      roundIndex: null,
      visible: true,
      actors: [
        { actorId: 'lawyer', progress: { state: 'pending' } },
        { actorId: 'judge', progress: { state: 'pending' } },
      ],
    },
  };

  db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date) VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, status, parent_run_id, cost_cap_usd, owner_pid) VALUES
    ('${runId}', 'case', 'running', NULL, 10, ${ownerPid}), ('${childId}', 'case', 'running', '${runId}', 10, NULL)`);
  db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run(
    runId,
    canonicalJson(snapshot),
    canonicalJsonSha256(snapshot),
  );
  db.prepare("INSERT INTO strict_attempts VALUES ('root', 1, ?, 'active', 'start', NULL)").run(
    ownerPid,
  );
  db.prepare('INSERT INTO strict_checkpoints VALUES (?, ?, 1, 1, ?, ?)').run(
    childId,
    runId,
    canonicalJson(checkpoint),
    canonicalJsonSha256(checkpoint),
  );
  return db;
}

const actorWrite = (revision: number, epoch = 1): Write => ({
  lease: { rootId: 'root', epoch },
  childId: 'child',
  expectedRevision: revision,
});

const permissiveValidator: StrictActorValidator = { validate: () => true };

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('strict worker: proven death and conservative recovery', () => {
  it('proves death only for ESRCH, not for permission denied', async () => {
    expect(ownerPidIsProvablyDead(process.pid)).toBe(false);
    expect(ownerPidIsProvablyDead(null)).toBe(false);
    expect(ownerPidIsProvablyDead(0)).toBe(false);
    expect(ownerPidIsProvablyDead(-1)).toBe(false);
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await once(child, 'exit');
    expect(ownerPidIsProvablyDead(child.pid!)).toBe(true);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
    });
    try {
      expect(ownerPidIsProvablyDead(12345)).toBe(false);
      kill.mockImplementation(() => {
        throw Object.assign(new Error('unknown'), { code: 'EIO' });
      });
      expect(ownerPidIsProvablyDead(12345)).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });

  it('refuses recovery when strict records exist for the candidate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-recovery-'));
    const path = join(dir, 'test.sqlite');
    const db = seedDatabase(path, process.pid);
    // hasStrictRecoveryRecords should return true because strict_runs/strict_attempts/strict_checkpoints exist
    expect(hasStrictRecoveryRecords(db, 'root')).toBe(true);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('strict worker: legacy writer exclusion', () => {
  it('throws LegacyIsolationError when strict records exist for the given IDs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-legacy-'));
    const path = join(dir, 'test.sqlite');
    const db = seedDatabase(path, process.pid);
    try {
      db.transaction(() => {
        expect(() => assertLegacyWritable(db, ['root'])).toThrow(LegacyIsolationError);
      })();
      // Transaction rolled back — no writes committed
      expect(db.prepare('SELECT count(*) FROM strict_calls').pluck().get()).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows legacy write when no strict records exist', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-legacy-clean-'));
    const path = join(dir, 'test.sqlite');
    const db = new Database(path);
    db.pragma('foreign_keys = ON');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    applyMigrations(db);
    db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date) VALUES ('case', 'civil', 'attore', '2025-01-01');
      INSERT INTO runs (id, case_id, status, parent_run_id) VALUES ('root', 'case', 'running', NULL);`);
    try {
      db.transaction(() => {
        // No strict records → legacy write is allowed
        expect(() => assertLegacyWritable(db, ['root'])).not.toThrow();
      })();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('strict worker: real PID and epoch fencing', () => {
  it('rejects dispatch from a different PID, then accepts from correct PID', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-pid-fence-'));
    try {
      // Spawn a long-lived process to be the "other" owner
      const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      try {
        await once(other, 'spawn');
        if (!other.pid) throw new Error('Missing PID');

        const otherDb = seedDatabase(join(dir, 'other.sqlite'), other.pid);
        const ownDb = seedDatabase(join(dir, 'own.sqlite'), process.pid);

        try {
          const otherStore = createStrictActors(otherDb, permissiveValidator);
          // Other PID cannot write to a lease owned by the other process
          expect(() => otherStore.dispatchActor(actorWrite(1, 1), 0, 'call-other')).toThrow(
            /lease|conflict|missing/i,
          );
          expect(otherDb.prepare('SELECT count(*) FROM strict_calls').pluck().get()).toBe(0);

          // Own PID can write
          const ownStore = createStrictActors(ownDb, permissiveValidator);
          const cp = ownStore.dispatchActor(actorWrite(1, 1), 0, 'call-own');
          expect(cp.revision).toBe(2);
          expect(
            ownDb
              .prepare('SELECT state FROM strict_calls WHERE call_id = ?')
              .pluck()
              .get('call-own'),
          ).toBe('dispatched');
        } finally {
          otherDb.close();
          ownDb.close();
        }
      } finally {
        if (other.exitCode === null && other.signalCode === null) {
          const exited = once(other, 'exit');
          other.kill('SIGKILL');
          await exited;
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects stale epoch even when same PID still exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-epoch-fence-'));
    try {
      const db = seedDatabase(join(dir, 'test.sqlite'), process.pid);
      try {
        // Advance the attempt to epoch 2 (orphan the epoch 1 lease)
        expect(
          db
            .prepare(
              "UPDATE strict_attempts SET state = 'drained', ended_at = 'end' WHERE root_id = 'root'",
            )
            .run().changes,
        ).toBe(1);
        db.prepare(
          "INSERT INTO strict_attempts VALUES ('root', 2, ?, 'active', 'start2', NULL)",
        ).run(process.pid);

        const store = createStrictActors(db, permissiveValidator);
        // Epoch 1 lease is stale — epoch 2 is active
        expect(() => store.dispatchActor(actorWrite(1, 1), 0, 'call-stale')).toThrow(
          /stale|invalid|lease/i,
        );
        expect(db.prepare('SELECT count(*) FROM strict_calls').pluck().get()).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('prototype dispatch lock contention and wrong-PID fencing', () => {
  let dir: string;
  let path: string;
  let db: Database.Database | undefined;
  let worker: ChildProcessWithoutNullStreams | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'strict-race-'));
    path = join(dir, 'race.sqlite');
  });
  afterEach(async () => {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const exited = once(worker, 'exit');
      worker.kill('SIGKILL');
      await exited;
    }
    worker = undefined;
    db?.close();
    db = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  function start(mode: 'inside-dispatch' | 'dispatch'): Promise<string> {
    worker = spawn(process.execPath, [viteNodePath, workerPath, path, mode], { stdio: 'pipe' });
    const child = worker;
    const line = new Promise<string>((resolve, reject) => {
      let output = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Worker timed out: ${output} ${stderr}`));
      }, 15000);
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        const end = output.indexOf('\n');
        if (end >= 0) {
          clearTimeout(timer);
          resolve(output.slice(0, end));
        }
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code, signal) => {
        if (!output.includes('\n')) {
          clearTimeout(timer);
          reject(new Error(`Worker exited ${code}/${signal}: ${stderr}`));
        }
      });
    });
    // Observe failures even if database setup throws before the caller awaits the worker.
    void line.catch(() => {});
    if (!child.pid) throw new Error('Missing worker PID');
    db = seedDatabase(path, child.pid);
    db.pragma('busy_timeout = 0');
    child.stdin.write('start\n');
    return line;
  }

  async function killWorker(): Promise<void> {
    if (!worker) throw new Error('Missing worker');
    const exited = once(worker, 'exit');
    expect(worker.kill('SIGKILL')).toBe(true);
    expect(await exited).toEqual([null, 'SIGKILL']);
    worker = undefined;
    db!.close();
    db = new Database(path);
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    db.pragma('busy_timeout = 0');
  }

  // This manual replacement is only a test fixture, not production recovery/admission.
  function replaceLease(): void {
    db!.exec(
      "UPDATE strict_attempts SET state = 'orphaned', ended_at = 'end' WHERE root_id = 'root'",
    );
    db!.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
    db!
      .prepare("INSERT INTO strict_attempts VALUES ('root', 2, ?, 'active', 'start2', NULL)")
      .run(process.pid);
  }

  function evidence(): {
    calls: unknown;
    receipts: unknown;
    rootRevision: unknown;
    transcripts: unknown;
    costs: unknown;
    checkpoint: unknown;
  } {
    const json = db!
      .prepare("SELECT checkpoint_json FROM strict_checkpoints WHERE child_id = 'child'")
      .pluck()
      .get();
    if (typeof json !== 'string') throw new Error('Missing checkpoint');
    return {
      calls: db!.prepare('SELECT call_id, state FROM strict_calls').all(),
      receipts: db!.prepare('SELECT call_id, operation FROM strict_call_receipts').all(),
      rootRevision: db!.prepare('SELECT protocol_revision FROM strict_runs').pluck().get(),
      transcripts: db!.prepare('SELECT COUNT(*) FROM transcripts').pluck().get(),
      costs: db!.prepare('SELECT COUNT(*) FROM cost_events').pluck().get(),
      checkpoint: JSON.parse(json),
    };
  }

  it('blocks a competing write while dispatch is uncommitted, then rolls back on death', async () => {
    // The worker blocks synchronously in the actor validator after call, checkpoint and receipt
    // writes, but before the immediate transaction commits. Its real PID owns the lease.
    expect(await start('inside-dispatch')).toBe('inside-dispatch');
    const before = evidence();
    expect(before).toMatchObject({
      calls: [],
      receipts: [],
      rootRevision: 0,
      transcripts: 0,
      costs: 0,
      checkpoint: {
        revision: 1,
        openTurn: {
          actors: [
            { actorId: 'lawyer', progress: { state: 'pending' } },
            { actorId: 'judge', progress: { state: 'pending' } },
          ],
        },
      },
    });
    const racer = createStrictActors(db!, permissiveValidator);
    expect(() => racer.dispatchActor(actorWrite(1), 0, 'call')).toThrow(/database is locked/i);
    expect(evidence()).toEqual(before);

    await killWorker();
    expect(evidence()).toEqual(before);
    replaceLease();
    expect(
      createStrictActors(db!, permissiveValidator).dispatchActor(actorWrite(1, 2), 0, 'call')
        .revision,
    ).toBe(2);
    expect(evidence()).toMatchObject({
      calls: [{ call_id: 'call', state: 'dispatched' }],
      receipts: [{ call_id: 'call', operation: 'dispatch' }],
      rootRevision: 1,
      transcripts: 0,
      costs: 0,
      checkpoint: {
        revision: 2,
        openTurn: {
          actors: [
            { actorId: 'lawyer', progress: { state: 'dispatched', callId: 'call' } },
            { actorId: 'judge', progress: { state: 'pending' } },
          ],
        },
      },
    });
  }, 20000);

  it('preserves a committed dispatch and fences competing and replacement processes', async () => {
    expect(await start('dispatch')).toBe('dispatched');
    const committed = evidence();
    expect(committed).toMatchObject({
      calls: [{ call_id: 'call', state: 'dispatched' }],
      receipts: [{ call_id: 'call', operation: 'dispatch' }],
      rootRevision: 1,
      transcripts: 0,
      costs: 0,
      checkpoint: {
        revision: 2,
        openTurn: {
          actors: [
            { actorId: 'lawyer', progress: { state: 'dispatched', callId: 'call' } },
            { actorId: 'judge', progress: { state: 'pending' } },
          ],
        },
      },
    });
    const racer = createStrictActors(db!, permissiveValidator);
    expect(() => racer.dispatchActor(actorWrite(1), 0, 'call')).toThrow(/lease/i);
    expect(evidence()).toEqual(committed);
    await killWorker();
    expect(evidence()).toEqual(committed);
    replaceLease();
    const replacement = createStrictActors(db!, permissiveValidator);
    expect(() => replacement.dispatchActor(actorWrite(2, 2), 0, 'call')).toThrow(
      /conflict|receipt/i,
    );
    expect(() => replacement.dispatchActor(actorWrite(2, 2), 0, 'different-call')).toThrow(
      /conflict|receipt/i,
    );
    expect(evidence()).toEqual(committed);
  }, 20000);
});

describe('prototype recovery protection after worker death', () => {
  /**
   * A worker process holds the lease. We kill it, then check that:
   * 1. hasStrictRecoveryRecords still returns true
   * 2. ownerPidIsProvablyDead returns true
   * 3. Legacy recovery still refuses to reclaim strict evidence
   */
  it('killed worker: strict evidence remains protected even after proven death', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-drain-'));
    const path = join(dir, 'drain.sqlite');

    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    try {
      await once(worker, 'spawn');
      if (!worker.pid) throw new Error('Missing PID');

      seedDatabase(path, worker.pid).close();

      // Open a separate handle to check state
      const checkDb = new Database(path);
      try {
        // Before death: not provably dead
        expect(ownerPidIsProvablyDead(worker.pid)).toBe(false);
        expect(hasStrictRecoveryRecords(checkDb, 'root')).toBe(true);
      } finally {
        checkDb.close();
      }

      // Kill the worker
      const exited = once(worker, 'exit');
      worker.kill('SIGKILL');
      await exited;

      // After death: provably dead
      expect(ownerPidIsProvablyDead(worker.pid)).toBe(true);
      const afterDeath = new Database(path);
      try {
        const candidate = listOrphanCandidates(afterDeath).find((row) => row.id === 'root');
        expect(candidate).toBeDefined();
        expect(markOrphaned(afterDeath, candidate!, 'interrupted')).toBe(false);
        expect(afterDeath.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
          'running',
        );
      } finally {
        afterDeath.close();
      }
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) {
        const exited = once(worker, 'exit');
        worker.kill('SIGKILL');
        await exited;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
