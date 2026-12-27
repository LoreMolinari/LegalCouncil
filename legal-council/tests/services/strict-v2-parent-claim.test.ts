import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { claimStrictV2Parent } from '../../src/db/strict-v2-parent-claim.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const worker = fileURLToPath(new URL('./strict-v2-parent-claim-worker.ts', import.meta.url));
const directories: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }),
  );
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function database(): Database.Database {
  const directory = mkdtempSync(join(tmpdir(), 'strict-v2-parent-claim-'));
  directories.push(directory);
  return new Database(join(directory, 'history.sqlite'));
}

async function start(path: string): Promise<{ child: ChildProcess; status: string }> {
  const child = spawn(process.execPath, [viteNode, worker, path, 'root'], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  children.push(child);
  const [message] = await once(child, 'message');
  return { child, status: (message as { status: string }).status };
}

describe('strict v2 parent claim', () => {
  it('excludes another connection until release', () => {
    const db = database();
    const other = new Database(db.name);
    const claim = claimStrictV2Parent(db, 'root');
    try {
      expect(() => claimStrictV2Parent(other, 'root')).toThrow();
      claim.assertHeld();
    } finally {
      claim.release();
    }
    const next = claimStrictV2Parent(other, 'root');
    next.release();
    other.close();
    db.close();
  });

  it('excludes another process until the owner dies', async () => {
    const db = database();
    const owner = await start(db.name);
    expect(owner.status).toBe('acquired');
    expect((await start(db.name)).status).toBe('unavailable');
    const exited = once(owner.child, 'exit');
    owner.child.kill('SIGKILL');
    await exited;
    const next = await start(db.name);
    expect(next.status).toBe('acquired');
    const nextExit = once(next.child, 'exit');
    next.child.send('release');
    await nextExit;
    db.close();
  }, 15000);

  it.each(['database', 'sidecar'] as const)(
    'permanently invalidates a claim when its %s identity changes',
    (target) => {
      const db = database();
      const claim = claimStrictV2Parent(db, 'root');
      const sidecar = `${db.name}.strict-v2-parent-${createHash('sha256')
        .update(JSON.stringify('root'), 'utf8')
        .digest('hex')}.lock`;
      const path = target === 'database' ? db.name : sidecar;
      renameSync(path, `${path}.original`);
      const replacement = new Database(path);
      expect(() => claim.assertHeld()).toThrow();
      expect(() => claim.release()).toThrow(/lost/);
      replacement.close();
      rmSync(path);
      renameSync(`${path}.original`, path);
      expect(() => claim.assertHeld()).toThrow(/lost/);
      expect(() => claimStrictV2Parent(db, 'root')).toThrow();
      db.close();
    },
  );
});
