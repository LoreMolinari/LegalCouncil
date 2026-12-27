import Database from 'better-sqlite3';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { applyStrictSchemaV1 } from '../../src/db/strict-schema.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-integrity.js';
import { createStrictActors } from '../../src/db/strict-actors.js';
import { ownerPidIsProvablyDead } from '../../src/db/process-liveness.js';
import {
  listOrphanCandidates,
  markOrphaned,
  isProtectedByStrictProtocol,
} from '../../src/db/run-recovery.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { actorWrite, seedActorDatabase } from './strict-crash-fixture.js';
import { addSibling } from './strict-handshake-race-fixture.js';

const workerPath = fileURLToPath(new URL('./strict-handshake-race-worker.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);

// V1 is a deliberately unregistered prototype. The actor fixture uses a permissive validator,
// so these tests exercise local fencing and persistence, not admission or production resume.
function openRecoveryDb(path: string, prototype = false): Database.Database {
  const db = new Database(path, { timeout: 0 });
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = FULL');
  applyMigrations(db);
  if (prototype) db.transaction(() => applyStrictSchemaV1(db))();
  db.exec(
    "INSERT INTO cases (id, procedure_type, role, proceeding_start_date) VALUES ('case', 'civil', 'attore', '2025-01-01')",
  );
  return db;
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  if (child.error || child.status !== 0 || !child.pid || !ownerPidIsProvablyDead(child.pid))
    throw new Error('Could not obtain a proven-dead child PID');
  return child.pid;
}

function seedRoot(db: Database.Database, id: string, pid: number): void {
  db.prepare(
    "INSERT INTO runs (id, case_id, status, parent_run_id, cost_cap_usd, owner_pid) VALUES (?, 'case', 'running', NULL, 10, ?)",
  ).run(id, pid);
}

function seedFence(db: Database.Database, id: string, pid: number): void {
  const snapshot = {
    version: 1,
    root: { id, case_id: 'case' },
    children: [{ id: 'child', case_id: 'case' }],
    provider: { provider: 'openai', model: 'model' },
  };
  db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run(
    id,
    canonicalJson(snapshot),
    canonicalJsonSha256(snapshot),
  );
  db.prepare("INSERT INTO strict_attempts VALUES (?, 1, ?, 'active', 'start', NULL)").run(id, pid);
}

function scalar(db: Database.Database, sql: string): unknown {
  return db.prepare(sql).pluck().get();
}

describe('multiprocess handshake and dispatch fencing', () => {
  let dir: string;
  let path: string;
  let db: Database.Database | undefined;
  let worker: ChildProcessWithoutNullStreams | undefined;
  let exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  let lines: AsyncIterableIterator<string>;
  let stderr: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'strict-handshake-'));
    path = join(dir, 'test.sqlite');
    stderr = '';
  });
  afterEach(async () => {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      worker.kill('SIGKILL');
      await exited;
    }
    worker = undefined;
    db?.close();
    db = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  function startWorker(): void {
    worker = spawn(process.execPath, [viteNodePath, workerPath, path], { stdio: 'pipe' });
    const child = worker;
    exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    void exited.catch(() => {});
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    if (!child.pid) throw new Error('Worker has no PID');
    db = seedActorDatabase(path, child.pid);
  }

  async function nextLine(): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const line = await Promise.race([
        lines.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Worker timed out: ${stderr}`)), 15000);
        }),
      ]);
      if (line.done) throw new Error(`Worker exited without output: ${stderr}`);
      return line.value;
    } finally {
      clearTimeout(timer);
    }
  }

  it('persists a worker dispatch across process death and blocks a replacement process', async () => {
    startWorker();
    addSibling(db!);
    worker!.stdin.write('dispatch\n');
    expect(await nextLine()).toBe('dispatched');
    expect(worker!.kill('SIGKILL')).toBe(true);
    expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
    worker = undefined;
    db!.close();
    db = new Database(path);
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    expect(scalar(db, "SELECT state FROM strict_calls WHERE call_id = 'handshake-call'")).toBe(
      'dispatched',
    );
    db.exec(
      "UPDATE strict_attempts SET state = 'orphaned', ended_at = 'end' WHERE root_id = 'root'",
    );
    db.prepare("INSERT INTO strict_attempts VALUES ('root', 2, ?, 'active', 'start2', NULL)").run(
      process.pid,
    );
    db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
    const store = createStrictActors(db, { validate: () => true });
    expect(() =>
      store.dispatchActor({ ...actorWrite(1, 2), childId: 'sibling' }, 0, 'replacement-call'),
    ).toThrow(/ambiguous call blocks dispatch/i);
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(1);
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_call_receipts')).toBe(1);
  });

  it('rejects a worker whose PID was swapped before dispatch', async () => {
    startWorker();
    db!.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
    worker!.stdin.write('dispatch\n');
    expect(await nextLine()).toMatch(/^error:.*lease/i);
    expect(scalar(db!, 'SELECT COUNT(*) FROM strict_calls')).toBe(0);
  });

  it('rejects a worker from a previous epoch even if PID matches', async () => {
    startWorker();
    db!.exec(
      "UPDATE strict_attempts SET state = 'drained', ended_at = 'end' WHERE root_id = 'root'",
    );
    db!
      .prepare("INSERT INTO strict_attempts VALUES ('root', 2, ?, 'active', 'start2', NULL)")
      .run(worker!.pid);
    worker!.stdin.write('dispatch\n');
    expect(await nextLine()).toMatch(/^error:.*lease/i);
    expect(scalar(db!, 'SELECT COUNT(*) FROM strict_calls')).toBe(0);
  });

  it('manually drains before prototype settlement and publication', async () => {
    startWorker();
    worker!.stdin.write('drain\n');
    expect(await nextLine()).toBe('dispatched');
    expect(await nextLine()).toBe('draining');
    expect(worker!.exitCode).toBeNull();
    expect(scalar(db!, "SELECT state FROM strict_calls WHERE call_id = 'handshake-call'")).toBe(
      'dispatched',
    );
    expect(scalar(db!, 'SELECT COUNT(*) FROM cost_events')).toBe(0);
    expect(scalar(db!, 'SELECT COUNT(*) FROM transcripts')).toBe(0);
    worker!.stdin.write('release\n');
    expect(await nextLine()).toBe('committed');
    expect(scalar(db!, "SELECT state FROM strict_calls WHERE call_id = 'handshake-call'")).toBe(
      'committed',
    );
    expect(scalar(db!, 'SELECT COUNT(*) FROM cost_events')).toBe(1);
    expect(scalar(db!, 'SELECT COUNT(*) FROM transcripts')).toBe(1);
    worker!.stdin.end();
    expect(await exited).toEqual({ code: 0, signal: null });
    worker = undefined;
  });

  it('serializes dispatch against an independent writer and preserves the strict reservation', async () => {
    startWorker();
    const candidate = listOrphanCandidates(db!)[0];
    expect(candidate.id).toBe('root');
    expect(markOrphaned(db!, candidate, 'dead')).toBe(false);
    db!.exec('BEGIN IMMEDIATE');
    try {
      worker!.stdin.write('dispatch\n');
      expect(await nextLine()).toMatch(/^error:.*locked/i);
      expect(scalar(db!, 'SELECT COUNT(*) FROM strict_calls')).toBe(0);
    } finally {
      db!.exec('ROLLBACK');
    }
    worker!.stdin.write('dispatch\n');
    expect(await nextLine()).toBe('dispatched');
    expect(scalar(db!, 'SELECT COUNT(*) FROM strict_calls')).toBe(1);
    expect(markOrphaned(db!, candidate, 'dead')).toBe(false);
    expect(scalar(db!, "SELECT status FROM runs WHERE id = 'root'")).toBe('running');
  });
});

describe('conservative recovery and independently interleaved updates', () => {
  let dir: string;
  let path: string;
  let db: Database.Database;
  let other: Database.Database | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'strict-recovery-'));
    path = join(dir, 'test.sqlite');
    db = openRecoveryDb(path, true);
    other = new Database(path, { timeout: 0 });
    other.pragma('foreign_keys = ON');
  });
  afterEach(() => {
    other?.close();
    other = undefined;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('proves death only on ESRCH, not on invalid or uncheckable PIDs', () => {
    expect(ownerPidIsProvablyDead(deadPid())).toBe(true);
    for (const pid of [process.pid, 0, -1, null]) expect(ownerPidIsProvablyDead(pid)).toBe(false);
    const kill = vi.spyOn(process, 'kill');
    try {
      for (const code of ['EPERM', 'EIO']) {
        kill.mockImplementation(() => {
          throw Object.assign(new Error('unknown'), { code });
        });
        expect(ownerPidIsProvablyDead(12345)).toBe(false);
      }
    } finally {
      kill.mockRestore();
    }
  });

  it('does not recover a strict-protected root even after its owner dies', () => {
    const pid = deadPid();
    seedRoot(db, 'strict-root', pid);
    seedFence(db, 'strict-root', pid);
    const candidate = listOrphanCandidates(db)[0];
    expect(candidate.id).toBe('strict-root');
    expect(isProtectedByStrictProtocol(db, 'strict-root')).toBe(true);
    expect(markOrphaned(db, candidate, 'dead')).toBe(false);
    expect(scalar(db, "SELECT status FROM runs WHERE id = 'strict-root'")).toBe('running');
  });

  it('does not recover a live owner', () => {
    seedRoot(db, 'live', process.pid);
    const candidate = listOrphanCandidates(db)[0];
    expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
    expect(markOrphaned(db, candidate, 'dead')).toBe(false);
    expect(scalar(db, "SELECT status FROM runs WHERE id = 'live'")).toBe('running');
  });

  it('recovers an unchanged legacy root when its owner is proven dead', () => {
    const pid = deadPid();
    seedRoot(db, 'dead', pid);
    db.exec("UPDATE runs SET heartbeat_at = '2000-01-01' WHERE id = 'dead'");
    expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(1);
    expect(scalar(db, "SELECT status FROM runs WHERE id = 'dead'")).toBe('errored');
  });

  it('does not overwrite a completion committed after the recovery scan', () => {
    const pid = deadPid();
    seedRoot(db, 'race', pid);
    const candidate = listOrphanCandidates(db)[0];
    expect(candidate.id).toBe('race');
    other!.exec("UPDATE runs SET status = 'completed' WHERE id = 'race'");
    expect(markOrphaned(db, candidate, 'dead')).toBe(false);
    expect(scalar(db, "SELECT status FROM runs WHERE id = 'race'")).toBe('completed');
  });

  it('rechecks a strict fence committed after the recovery scan', () => {
    const pid = deadPid();
    seedRoot(db, 'fence', pid);
    const candidate = listOrphanCandidates(db)[0];
    expect(candidate.id).toBe('fence');
    expect(isProtectedByStrictProtocol(db, 'fence')).toBe(false);
    seedFence(other!, 'fence', pid);
    expect(isProtectedByStrictProtocol(db, 'fence')).toBe(true);
    expect(markOrphaned(db, candidate, 'dead')).toBe(false);
    expect(scalar(db, "SELECT status FROM runs WHERE id = 'fence'")).toBe('running');
  });

  it('rechecks an independently updated heartbeat rather than trusting the scan', () => {
    const pid = deadPid();
    seedRoot(db, 'heartbeat', pid);
    const candidate = listOrphanCandidates(db)[0];
    expect(candidate.heartbeat_at).toBeNull();
    other!.exec("UPDATE runs SET heartbeat_at = 'new' WHERE id = 'heartbeat'");
    expect(markOrphaned(db, candidate, 'dead')).toBe(false);
    expect(scalar(db, "SELECT status FROM runs WHERE id = 'heartbeat'")).toBe('running');
    expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(1);
    expect(scalar(db, "SELECT status FROM runs WHERE id = 'heartbeat'")).toBe('errored');
  });

  it('rechecks an independently changed owner rather than trusting the scan', () => {
    const pid = deadPid();
    seedRoot(db, 'owner', pid);
    const candidate = listOrphanCandidates(db)[0];
    other!.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'owner'").run(process.pid);
    expect(markOrphaned(db, candidate, 'dead')).toBe(false);
    expect(scalar(db, "SELECT status FROM runs WHERE id = 'owner'")).toBe('running');
  });
});

describe('prototype legacy call conflicts', () => {
  let dir: string;
  let db: Database.Database;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'strict-legacy-'));
    db = seedActorDatabase(join(dir, 'test.sqlite'), process.pid);
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function seedLegacyTables(): void {
    db.exec(`CREATE TABLE calls (call_id TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE call_receipts (call_id TEXT NOT NULL, phase TEXT NOT NULL);`);
  }
  it('rejects a dispatched legacy call with the same ID without strict writes', () => {
    seedLegacyTables();
    db.exec("INSERT INTO calls VALUES ('legacy-call', 'dispatched')");
    const store = createStrictActors(db, { validate: () => true });
    expect(() => store.dispatchActor(actorWrite(1), 0, 'legacy-call')).toThrow(
      /legacy call conflict/i,
    );
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(0);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(0);
  });
  it.each(['dispatched', 'committed', 'failed'])('rejects any legacy call state: %s', (state) => {
    seedLegacyTables();
    db.prepare('INSERT INTO calls VALUES (?, ?)').run('legacy-call', state);
    expect(() =>
      createStrictActors(db, { validate: () => true }).dispatchActor(
        actorWrite(1),
        0,
        'legacy-call',
      ),
    ).toThrow(/legacy call conflict/i);
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(0);
  });
  it.each(['dispatch', 'success', 'failure'])('rejects receipt-only conflicts: %s', (phase) => {
    db.exec('CREATE TABLE call_receipts (call_id TEXT NOT NULL, phase TEXT NOT NULL)');
    db.prepare('INSERT INTO call_receipts VALUES (?, ?)').run('legacy-call', phase);
    expect(() =>
      createStrictActors(db, { validate: () => true }).dispatchActor(
        actorWrite(1),
        0,
        'legacy-call',
      ),
    ).toThrow(/legacy call receipt conflict/i);
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(0);
  });
  it('rejects a conflicting call committed after an earlier observation', () => {
    seedLegacyTables();
    const other = new Database(join(dir, 'test.sqlite'), { timeout: 0 });
    try {
      expect(db.prepare('SELECT 1 FROM calls WHERE call_id = ?').get('race-call')).toBeUndefined();
      other.prepare('INSERT INTO calls VALUES (?, ?)').run('race-call', 'committed');
      expect(() =>
        createStrictActors(db, { validate: () => true }).dispatchActor(
          actorWrite(1),
          0,
          'race-call',
        ),
      ).toThrow(/legacy call conflict/i);
      expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(0);
    } finally {
      other.close();
    }
  });
  it('holds the SQLite write lock from conflict observation through dispatch', () => {
    seedLegacyTables();
    const other = new Database(join(dir, 'test.sqlite'), { timeout: 0 });
    let observed = false;
    try {
      createStrictActors(db, {
        validate: ({ stage }) => {
          if (stage === 'before') {
            observed = true;
            expect(() =>
              other.prepare('INSERT INTO calls VALUES (?, ?)').run('race-call', 'committed'),
            ).toThrow(/locked/i);
          }
          return true;
        },
      }).dispatchActor(actorWrite(1), 0, 'race-call');
      expect(observed).toBe(true);
      expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(1);
    } finally {
      other.close();
    }
  });
  it('accepts a different ID when an unrelated legacy receipt exists', () => {
    seedLegacyTables();
    db.exec("INSERT INTO call_receipts VALUES ('old-call', 'success')");
    const cp = createStrictActors(db, { validate: () => true }).dispatchActor(
      actorWrite(1),
      0,
      'new-call',
    );
    expect(cp.openTurn?.actors[0].progress).toEqual({ state: 'dispatched', callId: 'new-call' });
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(1);
  });
  it('dispatches successfully when legacy call tables do not exist', () => {
    const cp = createStrictActors(db, { validate: () => true }).dispatchActor(
      actorWrite(1),
      0,
      'strict-call',
    );
    expect(cp.openTurn?.actors[0].progress).toEqual({ state: 'dispatched', callId: 'strict-call' });
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(1);
  });
});
