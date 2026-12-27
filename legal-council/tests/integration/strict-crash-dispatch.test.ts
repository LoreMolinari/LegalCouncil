import Database from 'better-sqlite3';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStrictActors } from '../../src/db/strict-actors.js';
import { previewResume, refuseResume } from '../../src/services/run-resume.js';
import { actorWrite, seedActorDatabase } from './strict-crash-fixture.js';

const workerPath = fileURLToPath(new URL('./strict-crash-worker.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);

// These exercise the isolated actor adapter, not a production strict worker or launch.
// The seeded snapshot and permissive validator are intentionally not production-valid.
describe('isolated strict actor writes across process crashes', () => {
  let dir: string;
  let path: string;
  let db: Database.Database | undefined;
  let worker: ChildProcessWithoutNullStreams | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'strict-crash-'));
    path = join(dir, 'test.sqlite');
  });
  afterEach(async () => {
    const child = worker;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill('SIGKILL');
      await exited;
    }
    worker = undefined;
    db?.close();
    db = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  function start(mode: string): {
    line: Promise<string>;
    exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  } {
    worker = spawn(process.execPath, [viteNodePath, workerPath, path, mode], { stdio: 'pipe' });
    const child = worker;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );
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
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code, signal) => {
        if (!output.includes('\n')) {
          clearTimeout(timer);
          reject(new Error(`Worker exited ${code}/${signal}: ${stderr}`));
        }
      });
    });
    // Observe early rejections even if fixture setup throws before the caller can await them.
    void line.catch(() => {});
    void exited.catch(() => {});
    if (!child.pid) throw new Error('Worker has no PID');
    db = seedActorDatabase(path, child.pid);
    return { line, exited };
  }
  async function killAt(mode: string, point: string): Promise<void> {
    const run = start(mode);
    worker!.stdin.write('start\n');
    expect(await run.line).toBe(point);
    expect(worker!.kill('SIGKILL')).toBe(true);
    expect(await run.exited).toEqual({ code: null, signal: 'SIGKILL' });
    worker = undefined;
    db!.close();
    db = new Database(path);
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
  }
  function scalar(sql: string): unknown {
    return db!.prepare(sql).pluck().get();
  }
  function checkpoint(): { revision: number; openTurn: { actors: Array<{ progress: unknown }> } } {
    const json = scalar("SELECT checkpoint_json FROM strict_checkpoints WHERE child_id = 'child'");
    if (typeof json !== 'string') throw new Error('Missing checkpoint');
    return JSON.parse(json);
  }
  function assertDispatched(): void {
    expect(scalar("SELECT state FROM strict_calls WHERE call_id = 'call'")).toBe('dispatched');
    expect(checkpoint().revision).toBe(2);
    expect(checkpoint().openTurn.actors[0].progress).toEqual({
      state: 'dispatched',
      callId: 'call',
    });
    expect(scalar('SELECT COUNT(*) FROM transcripts')).toBe(0);
    expect(scalar('SELECT COUNT(*) FROM cost_events')).toBe(0);
    expect(scalar('SELECT COUNT(*) FROM strict_call_receipts')).toBe(1);
    expect(scalar('SELECT protocol_revision FROM strict_runs')).toBe(1);
  }

  it('persists dispatch after SIGKILL and blocks another actor even under a newly seeded lease', async () => {
    await killAt('dispatch', 'dispatched');
    assertDispatched();
    // Simulate replacement of the dead owner's lease; this is not production recovery.
    db!.exec(
      "UPDATE strict_attempts SET state = 'orphaned', ended_at = 'end' WHERE root_id = 'root'",
    );
    db!.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
    db!
      .prepare("INSERT INTO strict_attempts VALUES ('root', 2, ?, 'active', 'start2', NULL)")
      .run(process.pid);
    const store = createStrictActors(db!, { validate: () => true });
    expect(() => store.dispatchActor(actorWrite(2, 2), 1, 'second')).toThrow(/actor order/i);
    expect(scalar('SELECT COUNT(*) FROM strict_calls')).toBe(1);
    assertDispatched();
  });

  it('rolls back dispatch killed inside its transaction after checkpoint and receipt writes', async () => {
    await killAt('inside-dispatch', 'inside-dispatch');
    expect(scalar('SELECT COUNT(*) FROM strict_calls')).toBe(0);
    expect(scalar('SELECT COUNT(*) FROM strict_call_receipts')).toBe(0);
    expect(scalar('SELECT COUNT(*) FROM transcripts')).toBe(0);
    expect(scalar('SELECT COUNT(*) FROM cost_events')).toBe(0);
    expect(scalar('SELECT protocol_revision FROM strict_runs')).toBe(0);
    expect(checkpoint().revision).toBe(1);
    expect(checkpoint().openTurn.actors[0].progress).toEqual({ state: 'pending' });
  });

  it('rolls back an actor success killed inside its transaction after publication writes', async () => {
    await killAt('inside-success', 'inside-success');
    assertDispatched();
  });

  it('persists a completed success and its cost, transcript, checkpoint and receipts after SIGKILL', async () => {
    await killAt('success', 'committed');
    expect(scalar("SELECT state FROM strict_calls WHERE call_id = 'call'")).toBe('committed');
    expect(checkpoint().revision).toBe(3);
    expect(checkpoint().openTurn.actors[0].progress).toMatchObject({
      state: 'succeeded',
      callId: 'call',
      costComplete: true,
      result: { content: 'answer' },
    });
    expect(scalar("SELECT cost_usd FROM cost_events WHERE id = 'call'")).toBe(0.5);
    expect(scalar("SELECT content FROM transcripts WHERE id = 'strict:call'")).toBe('answer');
    expect(scalar('SELECT COUNT(*) FROM strict_call_receipts')).toBe(2);
    expect(scalar('SELECT protocol_revision FROM strict_runs')).toBe(2);
  });

  it('persists an uncertain failure and known lower-bound cost after SIGKILL', async () => {
    await killAt('failure', 'failed');
    expect(scalar("SELECT state FROM strict_calls WHERE call_id = 'call'")).toBe('uncertain');
    expect(checkpoint().revision).toBe(3);
    expect(checkpoint().openTurn.actors[0].progress).toEqual({
      state: 'uncertain',
      callId: 'call',
      error: 'provider failed',
    });
    expect(scalar("SELECT cost_usd FROM cost_events WHERE id = 'call'")).toBe(0.5);
    expect(scalar('SELECT COUNT(*) FROM transcripts')).toBe(0);
    expect(scalar('SELECT COUNT(*) FROM strict_call_receipts')).toBe(2);
    expect(scalar('SELECT protocol_revision FROM strict_runs')).toBe(2);
  });

  it('rejects a write by a process whose stored owner PID was changed before dispatch', async () => {
    const run = start('dispatch');
    db!.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
    worker!.stdin.write('start\n');
    expect(await run.line).toMatch(/^error:.*lease/i);
    expect(await run.exited).toEqual({ code: 1, signal: null });
    worker = undefined;
    expect(scalar('SELECT COUNT(*) FROM strict_calls')).toBe(0);
    expect(scalar('SELECT protocol_revision FROM strict_runs')).toBe(0);
    expect(checkpoint().revision).toBe(1);
  });

  it('rejects a previous epoch even when the same process still owns the root', async () => {
    const run = start('dispatch');
    if (!worker?.pid) throw new Error('Worker has no PID');
    db!.exec(
      "UPDATE strict_attempts SET state = 'drained', ended_at = 'end' WHERE root_id = 'root'",
    );
    db!
      .prepare("INSERT INTO strict_attempts VALUES ('root', 2, ?, 'active', 'start2', NULL)")
      .run(worker.pid);
    worker.stdin.write('start\n');
    expect(await run.line).toMatch(/^error:.*lease/i);
    expect(await run.exited).toEqual({ code: 1, signal: null });
    worker = undefined;
    expect(scalar('SELECT COUNT(*) FROM strict_calls')).toBe(0);
    expect(scalar('SELECT protocol_revision FROM strict_runs')).toBe(0);
    expect(checkpoint().revision).toBe(1);
  });

  it('production preview remains ineligible and resume refuses after a dispatched worker crash', async () => {
    await killAt('dispatch', 'dispatched');
    // Set errored solely to reach the production preview's errored-root branch.
    db!.exec("UPDATE runs SET status = 'errored' WHERE id = 'root'");
    expect(previewResume(db!, 'root')).toMatchObject({
      eligible: false,
      preview_token: null,
      uncertain_charges: true,
    });
    expect(() => refuseResume()).toThrow(/Resume is unavailable/);
    assertDispatched();
  });
});
