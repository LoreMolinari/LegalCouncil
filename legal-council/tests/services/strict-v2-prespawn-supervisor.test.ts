import Database from 'better-sqlite3';
import { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { superviseStrictV2PrespawnControl } from '../../src/services/strict-v2-prespawn-supervisor.js';
import { useStrictV2ExitAuthorization } from '../../src/services/strict-v2-exit.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const worker = fileURLToPath(new URL('./strict-v2-prespawn-supervisor-worker.ts', import.meta.url));
const directories: string[] = [];
const controls: ReturnType<typeof superviseStrictV2PrespawnControl>[] = [];
const databases: Database.Database[] = [];
const binding = { rootId: 'root', generation: 2 };
// The worker runs through vite-node, which transpiles its import graph on every spawn, and the
// full suite shares the CPU. Only a failing test waits for this limit.
const WORKER_MS = 30_000;

function fixture(mode: string) {
  const directory = mkdtempSync(join(tmpdir(), 'prespawn-control-'));
  directories.push(directory);
  const db = new Database(join(directory, 'test.sqlite'));
  databases.push(db);
  db.exec(`
    CREATE TABLE strict_v2_roots (root_id TEXT, active_generation INTEGER);
    CREATE TABLE strict_v2_attempts
      (root_id TEXT, generation INTEGER, worker_pid INTEGER, process_identity TEXT,
       handshake_nonce_id TEXT, state TEXT);
    CREATE TABLE strict_v2_spawn_capability_bindings
      (root_id TEXT, generation INTEGER, worker_pid INTEGER, process_identity TEXT);
    INSERT INTO strict_v2_roots VALUES ('root', 2);
    INSERT INTO strict_v2_attempts VALUES ('root', 2, NULL, NULL, 'persisted-nonce', 'unbound');
  `);
  const control = superviseStrictV2PrespawnControl(
    db,
    binding,
    'ab'.repeat(32),
    process.execPath,
    [viteNode, worker, mode],
    WORKER_MS,
  );
  controls.push(control);
  return { db, control };
}

afterEach(async () => {
  for (const control of controls) control.stop();
  await Promise.all(controls.splice(0).map((control) => control.exited));
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('experimental pre-spawn parent control', { timeout: 2 * WORKER_MS }, () => {
  it('observes the actual clean child exit but cannot authorize settlement', async () => {
    const { db, control } = fixture('success');
    const evidence = await control.ready;
    expect(db.prepare('SELECT handshake_nonce_id FROM strict_v2_attempts').get()).toEqual({
      handshake_nonce_id: 'persisted-nonce',
    });
    const exit = await control.exited;
    expect(exit).toEqual({ code: 0, signal: null });
    const settle = () => Promise.resolve(true);
    const expected = {
      rootId: evidence.rootId,
      generation: evidence.generation,
      workerPid: evidence.pid,
      processIdentity: evidence.processIdentity,
      handshakeNonceId: evidence.handshakeId,
    };
    expect(await useStrictV2ExitAuthorization(exit, expected, settle)).toBe(false);
    expect(await useStrictV2ExitAuthorization(exit, expected, settle)).toBe(false);
  });

  it.each([
    'wrong-ack',
    'missing-binding',
    'wrong-db-identity',
    'exit-before-bound',
    'duplicate-offer',
    'duplicate-ack',
  ])('rejects %s without settlement', async (mode) => {
    const { control } = fixture(mode);
    await expect(control.ready).rejects.toThrow();
    expect(await control.exited).not.toBeUndefined();
  });

  it('terminates a child that sends a late duplicate bound message', async () => {
    const { control } = fixture('duplicate-bound');
    await control.ready.catch(() => undefined);
    const exit = await control.exited;
    expect(exit).not.toEqual({ code: 0, signal: null });
  });

  it('observes messages after exit until close before releasing the root claim', async () => {
    const inserted = vi.fn();
    let targetPid: number | undefined;
    let observers = 0;
    let observersAtClose = -1;
    const emit: (this: ChildProcess, event: string | symbol, ...args: unknown[]) => boolean =
      ChildProcess.prototype.emit;
    const spy = vi.spyOn(ChildProcess.prototype, 'emit').mockImplementation(function (
      this: ChildProcess,
      event: string | symbol,
      ...args: unknown[]
    ): boolean {
      if (event === 'exit' && this.pid === targetPid) {
        const result = emit.call(this, event, ...args);
        observers = this.listenerCount('message');
        this.emit('message', { unexpected: true });
        inserted();
        return result;
      }
      if (event === 'close' && this.pid === targetPid)
        observersAtClose = this.listenerCount('message');
      return emit.call(this, event, ...args);
    });
    try {
      const { control } = fixture('success');
      const evidence = await control.ready;
      targetPid = evidence.pid;
      expect(await control.exited).toEqual({ code: 0, signal: null });
      expect(inserted).toHaveBeenCalledOnce();
      expect(observers).toBeGreaterThan(0);
      expect(observersAtClose).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('observes a signal when stopped after binding', async () => {
    const { control } = fixture('wait');
    await control.ready;
    control.stop();
    expect(await control.exited).toEqual({ code: null, signal: 'SIGKILL' });
  });
});
