import Database from 'better-sqlite3';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { previewResume, refuseResume } from '../../src/services/run-resume.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';

const workerPath = fileURLToPath(new URL('./strict-v2-crash-worker.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);

describe('experimental strict v2 crash gate', () => {
  let dir: string;
  let path: string;
  let db: Database.Database | undefined;
  let worker: ChildProcessWithoutNullStreams | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'strict-v2-crash-'));
    path = join(dir, 'history.sqlite');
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

  async function killAt(mode: string): Promise<void> {
    worker = spawn(process.execPath, [viteNodePath, workerPath, path, mode], { stdio: 'pipe' });
    const child = worker;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );
    const ready = new Promise<string>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Worker timed out: ${stdout} ${stderr}`));
      }, 15000);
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
    void exited.catch(() => {});
    expect(await ready).toBe(mode);
    expect(child.kill('SIGKILL')).toBe(true);
    expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
    worker = undefined;
    db = new Database(path);
    prepareStrictV2Writer(db);
  }

  function scalar(sql: string): unknown {
    return db!.prepare(sql).pluck().get();
  }

  function checkpoint(): ChildCheckpoint {
    const bytes = scalar(
      "SELECT checkpoint_bytes FROM strict_v2_checkpoints WHERE child_id = 'child'",
    );
    if (!Buffer.isBuffer(bytes)) throw new Error('Missing checkpoint');
    return JSON.parse(bytes.toString());
  }

  function assertHistory(
    revision: number,
    progress: object,
    phases: string[],
    costCount: number,
    transcriptCount: number,
  ): void {
    expect(checkpoint().revision).toBe(revision);
    expect(checkpoint().openTurn?.actors[0].progress).toMatchObject(progress);
    expect(
      db!.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
    ).toEqual(phases);
    expect(scalar('SELECT COUNT(*) FROM cost_events')).toBe(costCount);
    expect(scalar('SELECT COUNT(*) FROM transcripts')).toBe(transcriptCount);
    expect(scalar('SELECT COUNT(*) FROM strict_v2_journal')).toBe(
      scalar('SELECT COUNT(*) FROM strict_v2_operation_receipts'),
    );
    for (const phase of ['dispatch', 'success', 'failure']) {
      expect(
        scalar(`SELECT COUNT(*) FROM strict_v2_journal WHERE operation_type = 'call_${phase}'`),
      ).toBe(phases.includes(phase) ? 1 : 0);
    }
    expect(scalar("SELECT status FROM runs WHERE id = 'root'")).toBe('running');
    expect(scalar("SELECT full_cap FROM strict_v2_roots WHERE root_id = 'root'")).toBe(2);
    expect(db!.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db!.pragma('foreign_key_check')).toEqual([]);
  }

  it('rolls back dispatch killed after its receipt insert', async () => {
    await killAt('inside-dispatch');
    assertHistory(2, { state: 'pending' }, [], 0, 0);
  });

  it('retains a committed dispatch and rejects a different process as owner', async () => {
    await killAt('dispatch');
    assertHistory(3, { state: 'dispatched', callId: 'call' }, ['dispatch'], 0, 0);
    const writes = strictV2WorkerWrites({
      db: db!,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'nonce',
    });
    expect(() =>
      writes.dispatchActor(
        { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' },
        { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: 3 },
        0,
        'another-call',
      ),
    ).toThrow(/lease/i);
    expect(previewResume(db!, 'root').eligible).toBe(false);
    expect(() => refuseResume()).toThrow(/resume is unavailable/i);
    assertHistory(3, { state: 'dispatched', callId: 'call' }, ['dispatch'], 0, 0);
  });

  it('rolls back success killed after cost and transcript insertion', async () => {
    await killAt('inside-success');
    assertHistory(3, { state: 'dispatched', callId: 'call' }, ['dispatch'], 0, 0);
  });

  it('retains committed success, receipts, cost and transcript', async () => {
    await killAt('success');
    assertHistory(
      4,
      { state: 'succeeded', callId: 'call', costComplete: true },
      ['dispatch', 'success'],
      1,
      1,
    );
    expect(scalar("SELECT cost_usd FROM cost_events WHERE id = 'call'")).toBe(0.000001);
    expect(scalar("SELECT content FROM transcripts WHERE id = 'strict:call'")).toBe('answer');
  });

  it('rolls back failure killed after cost insertion', async () => {
    await killAt('inside-failure');
    assertHistory(3, { state: 'dispatched', callId: 'call' }, ['dispatch'], 0, 0);
  });

  it('retains committed uncertain failure and its known cost', async () => {
    await killAt('failure');
    assertHistory(
      4,
      { state: 'uncertain', callId: 'call', error: 'provider failed' },
      ['dispatch', 'failure'],
      1,
      0,
    );
    expect(scalar("SELECT cost_usd FROM cost_events WHERE id = 'call'")).toBe(0.000001);
  });

  it.each([
    ['inside-drain', 'active', 0],
    ['drain', 'drained', 1],
  ] as const)(
    'preserves the atomic drain barrier when killed at %s',
    async (mode, state, drainCount) => {
      await killAt(mode);
      assertHistory(2, { state: 'pending' }, [], 0, 0);
      const attempt = db!
        .prepare('SELECT state, ended_at FROM strict_v2_attempts WHERE root_id = ?')
        .get('root');
      expect(attempt).toEqual({
        state,
        ended_at: drainCount ? expect.any(String) : null,
      });
      const drainRows = db!
        .prepare(
          `SELECT j.operation_id, j.operation_type, j.root_revision, j.created_at,
                  r.kind, r.operation_id AS receipt_id
           FROM strict_v2_journal j JOIN strict_v2_operation_receipts r
             ON r.operation_id = j.operation_id
           WHERE j.root_id = 'root' AND j.operation_type = 'drain'`,
        )
        .all();
      expect(drainRows).toHaveLength(drainCount);
      if (drainCount) {
        expect(drainRows[0]).toMatchObject({
          operation_id: expect.any(String),
          operation_type: 'drain',
          root_revision: scalar("SELECT root_revision FROM strict_v2_roots WHERE root_id = 'root'"),
          created_at: (attempt as { ended_at: string }).ended_at,
          kind: 'drain',
          receipt_id: (drainRows[0] as { operation_id: string }).operation_id,
        });
      }
      expect(scalar("SELECT root_revision FROM strict_v2_roots WHERE root_id = 'root'")).toBe(
        scalar('SELECT COUNT(*) FROM strict_v2_journal'),
      );
      expect(scalar('SELECT COUNT(*) FROM run_outcomes')).toBe(0);
      expect(previewResume(db!, 'root').eligible).toBe(false);
      expect(() => refuseResume()).toThrow(/resume is unavailable/i);
    },
  );

  function assertBoundary(revision: number, checkpointCount: number, finishCount: number): void {
    const row = db!
      .prepare(
        `SELECT child_revision, checkpoint_sha256 FROM strict_v2_checkpoints
         WHERE root_id = 'root' AND child_id = 'child'`,
      )
      .get() as { child_revision: number; checkpoint_sha256: string };
    expect(row.child_revision).toBe(revision);
    expect(checkpoint().revision).toBe(revision);
    expect(scalar("SELECT root_revision FROM strict_v2_roots WHERE root_id = 'root'")).toBe(
      scalar('SELECT COUNT(*) FROM strict_v2_journal'),
    );
    expect(scalar('SELECT COUNT(*) FROM strict_v2_journal')).toBe(
      scalar('SELECT COUNT(*) FROM strict_v2_operation_receipts'),
    );
    for (const [kind, count] of [
      ['checkpoint', checkpointCount],
      ['finish', finishCount],
    ] as const) {
      expect(
        db!
          .prepare(
            `SELECT j.pre_child_revision, j.post_child_revision, j.checkpoint_sha256
             FROM strict_v2_journal j JOIN strict_v2_operation_receipts r
               ON r.operation_id = j.operation_id AND r.kind = j.operation_type
             WHERE j.root_id = 'root' AND j.operation_type = ?`,
          )
          .all(kind),
      ).toEqual(
        count
          ? [
              {
                pre_child_revision: kind === 'checkpoint' ? 4 : 5,
                post_child_revision: kind === 'checkpoint' ? 5 : 6,
                checkpoint_sha256:
                  kind === 'finish' || !finishCount ? row.checkpoint_sha256 : expect.any(String),
              },
            ]
          : [],
      );
    }
    expect(
      db!.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
    ).toEqual(['dispatch', 'success']);
    expect(scalar("SELECT cost_usd FROM cost_events WHERE id = 'call'")).toBe(0.000001);
    expect(scalar("SELECT content FROM transcripts WHERE id = 'strict:call'")).toBe('answer');
    expect(scalar('SELECT COUNT(*) FROM cost_events')).toBe(1);
    expect(scalar('SELECT COUNT(*) FROM transcripts')).toBe(1);
    expect(scalar("SELECT status FROM runs WHERE id = 'root'")).toBe('running');
    expect(scalar("SELECT full_cap FROM strict_v2_roots WHERE root_id = 'root'")).toBe(2);
    expect(db!.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db!.pragma('foreign_key_check')).toEqual([]);
  }

  it('rolls back a checkpoint killed after its journal and receipt inserts', async () => {
    await killAt('inside-checkpoint');
    assertBoundary(4, 0, 0);
    expect(checkpoint().openTurn?.actors[0].progress).toMatchObject({
      state: 'succeeded',
      callId: 'call',
      costComplete: true,
    });
    expect(checkpoint().machine.turnResults).toEqual({});
    expect(checkpoint().terminal).toBeNull();
    expect(scalar('SELECT COUNT(*) FROM run_outcomes')).toBe(0);
  });

  it('retains a committed checkpoint after a crash', async () => {
    await killAt('checkpoint');
    assertBoundary(5, 1, 0);
    expect(checkpoint().openTurn).toBeNull();
    expect(checkpoint().machine.turnResults).toEqual({ phase: { plea: 'answer' } });
    expect(checkpoint().terminal).toBeNull();
    expect(scalar('SELECT COUNT(*) FROM run_outcomes')).toBe(0);
  });

  it('rolls back finish killed after its outcome, checkpoint, journal and receipt writes', async () => {
    await killAt('inside-finish');
    assertBoundary(5, 1, 0);
    expect(checkpoint().openTurn).toBeNull();
    expect(checkpoint().machine.status).toBe('running');
    expect(checkpoint().terminal).toBeNull();
    expect(scalar('SELECT COUNT(*) FROM run_outcomes')).toBe(0);
  });

  it('retains committed finish and its outcome after a crash', async () => {
    await killAt('finish');
    assertBoundary(6, 1, 1);
    expect(checkpoint().openTurn).toBeNull();
    expect(checkpoint().machine.status).toBe('completed');
    expect(checkpoint().terminal).toMatchObject({
      status: 'completed',
      sentenza: { run_id: 'child', procedure_id: 'p', labelled_simulata: true },
    });
    expect(
      db!.prepare('SELECT id, run_id, procedure_id, total_spend_usd FROM run_outcomes').all(),
    ).toEqual([{ id: 'child', run_id: 'root', procedure_id: 'p', total_spend_usd: 0.000001 }]);
  });
});
