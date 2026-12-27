import Database from 'better-sqlite3';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStrictActors } from '../../src/db/strict-actors.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-integrity.js';
import { seedActorDatabase } from './strict-crash-fixture.js';

const workerPath = fileURLToPath(new URL('./strict-crash-worker.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);

// Seed a second pending child before the worker starts. This fixture deliberately bypasses
// admission and semantic validation; it tests only the isolated adapter's ambiguity guard.
function addSibling(db: Database.Database): void {
  db.exec(
    "INSERT INTO runs (id, case_id, status, parent_run_id, cost_cap_usd) VALUES ('sibling', 'case', 'running', 'root', 10)",
  );
  const snapshotJson = db.prepare('SELECT snapshot_json FROM strict_runs').pluck().get();
  const checkpointJson = db.prepare('SELECT checkpoint_json FROM strict_checkpoints').pluck().get();
  if (typeof snapshotJson !== 'string' || typeof checkpointJson !== 'string')
    throw new Error('Missing fixture data');
  const snapshot = JSON.parse(snapshotJson);
  snapshot.children.push({ id: 'sibling', case_id: 'case' });
  const checkpoint = { ...JSON.parse(checkpointJson), childId: 'sibling' };
  db.prepare('UPDATE strict_runs SET snapshot_json = ?, snapshot_sha256 = ?').run(
    canonicalJson(snapshot),
    canonicalJsonSha256(snapshot),
  );
  db.prepare('INSERT INTO strict_checkpoints VALUES (?, ?, 1, 1, ?, ?)').run(
    'sibling',
    'root',
    canonicalJson(checkpoint),
    canonicalJsonSha256(checkpoint),
  );
}

const siblingWrite = {
  lease: { rootId: 'root', epoch: 2 },
  childId: 'sibling',
  expectedRevision: 1,
};

describe('isolated cross-child dispatch after crash', () => {
  let dir: string;
  let path: string;
  let db: Database.Database | undefined;
  let worker: ChildProcessWithoutNullStreams | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'strict-sibling-crash-'));
    path = join(dir, 'test.sqlite');
  });
  afterEach(async () => {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const exited = new Promise<void>((resolve) => worker!.once('exit', () => resolve()));
      worker.kill('SIGKILL');
      await exited;
    }
    worker = undefined;
    db?.close();
    db = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it('allows the same pending sibling actor when no call is ambiguous', () => {
    db = seedActorDatabase(path, process.pid);
    addSibling(db);
    const store = createStrictActors(db, { validate: () => true });
    const checkpoint = store.dispatchActor(
      { ...siblingWrite, lease: { rootId: 'root', epoch: 1 } },
      0,
      'sibling-call',
    );
    expect(checkpoint.openTurn?.actors[0].progress).toEqual({
      state: 'dispatched',
      callId: 'sibling-call',
    });
  });

  it('blocks a pending first actor in a sibling after a dispatched worker is killed', async () => {
    worker = spawn(process.execPath, [viteNodePath, workerPath, path, 'dispatch'], {
      stdio: 'pipe',
    });
    const child = worker;
    if (!child.pid) throw new Error('Worker has no PID');
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );
    const line = new Promise<string>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(
        () => reject(new Error(`Worker timeout: ${stdout} ${stderr}`)),
        15000,
      );
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        const end = stdout.indexOf('\n');
        if (end >= 0) {
          clearTimeout(timer);
          resolve(stdout.slice(0, end));
        }
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code, signal) => {
        if (!stdout.includes('\n')) {
          clearTimeout(timer);
          reject(new Error(`Worker exited ${code}/${signal}: ${stderr}`));
        }
      });
    });
    void line.catch(() => {});
    void exited.catch(() => {});
    db = seedActorDatabase(path, child.pid);
    addSibling(db);
    child.stdin.write('start\n');
    expect(await line).toBe('dispatched');
    expect(child.kill('SIGKILL')).toBe(true);
    expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
    worker = undefined;
    db.close();
    db = new Database(path);
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    // Manually seed a replacement lease: this is not a test of recovery or owner fencing.
    db.exec(
      "UPDATE strict_attempts SET state = 'orphaned', ended_at = 'end' WHERE root_id = 'root'",
    );
    db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
    db.prepare("INSERT INTO strict_attempts VALUES ('root', 2, ?, 'active', 'start2', NULL)").run(
      process.pid,
    );
    const before = db
      .prepare("SELECT checkpoint_json FROM strict_checkpoints WHERE child_id = 'sibling'")
      .pluck()
      .get();
    if (typeof before !== 'string') throw new Error('Missing sibling checkpoint');
    // Index 0 with all actors pending satisfies local actor ordering. A refusal here
    // must come from the dead child's ambiguous dispatch, not the sibling's order.
    const sibling = JSON.parse(before);
    expect(
      sibling.openTurn.actors.map((actor: { progress: { state: string } }) => actor.progress.state),
    ).toEqual(['pending', 'pending']);
    const store = createStrictActors(db, { validate: () => true });
    expect(() => store.dispatchActor(siblingWrite, 0, 'sibling-call')).toThrow(
      /ambiguous call blocks dispatch/i,
    );
    expect(db.prepare('SELECT COUNT(*) FROM strict_calls').pluck().get()).toBe(1);
    expect(db.prepare("SELECT state FROM strict_calls WHERE call_id = 'call'").pluck().get()).toBe(
      'dispatched',
    );
    expect(
      db
        .prepare("SELECT checkpoint_json FROM strict_checkpoints WHERE child_id = 'sibling'")
        .pluck()
        .get(),
    ).toBe(before);
    expect(db.prepare('SELECT protocol_revision FROM strict_runs').pluck().get()).toBe(1);
  });
});
