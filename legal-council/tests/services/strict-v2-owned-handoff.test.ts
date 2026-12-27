import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { challengeStrictV2Child } from '../../src/services/strict-v2-handshake.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const worker = fileURLToPath(new URL('./strict-v2-owned-handoff-worker.ts', import.meta.url));
const directories: string[] = [];
const children: ChildProcess[] = [];

function database(): Database.Database {
  const directory = mkdtempSync(join(tmpdir(), 'strict-v2-owned-handoff-'));
  directories.push(directory);
  return new Database(join(directory, 'history.sqlite'));
}

function start(path: string): ChildProcess {
  const child = spawn(process.execPath, [viteNode, worker, path], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  children.push(child);
  return child;
}

afterEach(async () => {
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }),
  );
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('experimental strict v2 owned handoff', () => {
  it('binds the handshake to an exclusive cross-process claim until drain release', async () => {
    const db = database();
    const child = start(db.name);
    const evidence = await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
    const [message] = await once(child, 'message');
    expect(message).toEqual({ kind: 'acquired', evidence });
    expect(() => claimStrictV2Execution(db, 'root')).toThrow();
    const held = once(child, 'message');
    child.send('check');
    expect((await held)[0]).toEqual({ kind: 'held' });
    const released = once(child, 'message');
    child.send('release');
    expect((await released)[0]).toEqual({ kind: 'released' });
    const next = claimStrictV2Execution(db, 'root');
    next.release();
    const exited = once(child, 'exit');
    child.send('exit');
    await exited;
    db.close();
  });

  it('refuses a copied binding without a private parent channel', async () => {
    const db = database();
    const child = spawn(process.execPath, [viteNode, worker, db.name, 'no-ipc'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    children.push(child);
    expect((await once(child, 'exit'))[0]).toBe(0);
    const claim = claimStrictV2Execution(db, 'root');
    claim.release();
    db.close();
  });

  it('fails closed when a competing process already owns the root', async () => {
    const db = database();
    const claim = claimStrictV2Execution(db, 'root');
    const child = start(db.name);
    const exited = once(child, 'exit');
    await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
    expect((await exited)[0]).toBe(1);
    expect(() => claimStrictV2Execution(db, 'root')).toThrow();
    claim.release();
    db.close();
  });

  it('refuses a parent challenge for a different generation before claiming', async () => {
    const db = database();
    const child = start(db.name);
    const exited = once(child, 'exit');
    await expect(
      challengeStrictV2Child(child, { rootId: 'root', generation: 2 }),
    ).rejects.toThrow();
    await exited;
    const claim = claimStrictV2Execution(db, 'root');
    claim.release();
    db.close();
  });

  it('fences the capability on parent disconnect without releasing the live claim', async () => {
    const db = database();
    const child = start(db.name);
    await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
    await once(child, 'message');
    const exited = once(child, 'exit');
    child.disconnect();
    expect((await exited)[0]).toBe(0);
    const claim = claimStrictV2Execution(db, 'root');
    claim.release();
    db.close();
  });
});
