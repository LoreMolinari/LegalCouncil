import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { linkSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const worker = fileURLToPath(new URL('./strict-v2-execution-claim-worker.ts', import.meta.url));
const directories: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function database(): Database.Database {
  const directory = mkdtempSync(join(tmpdir(), 'strict-v2-claim-'));
  directories.push(directory);
  return new Database(join(directory, 'history.sqlite'));
}

async function start(
  path: string,
  rootId = 'root',
): Promise<{ child: ChildProcess; status: string }> {
  const child = spawn(process.execPath, [viteNode, worker, path, rootId], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  children.push(child);
  const [message] = await once(child, 'message');
  return { child, status: (message as { status: string }).status };
}

describe('strict v2 execution claim', () => {
  it('excludes a second connection and survives a duplicate release', () => {
    const db = database();
    const other = new Database(db.name);
    const claim = claimStrictV2Execution(db, 'root');
    expect(() => claimStrictV2Execution(other, 'root')).toThrow();
    claim.assertHeld();
    claim.release();
    expect(() => claim.assertHeld()).toThrow();
    expect(() => claim.release()).toThrow();
    const next = claimStrictV2Execution(other, 'root');
    next.release();
    other.close();
    db.close();
  });

  it('refuses memory databases and nested transactions', () => {
    const memory = new Database(':memory:');
    expect(() => claimStrictV2Execution(memory, 'root')).toThrow();
    memory.close();
    const db = database();
    db.exec('BEGIN');
    expect(() => claimStrictV2Execution(db, 'root')).toThrow();
    db.exec('ROLLBACK');
    db.close();
  });

  it('rejects invalid root identifiers', () => {
    const db = database();
    for (const rootId of ['', ' root', 'root ', 'x'.repeat(513)]) {
      expect(() => claimStrictV2Execution(db, rootId)).toThrow(/root/);
    }
    db.close();
  });

  it('isolates roots in one database and equal roots in different databases', () => {
    const first = database();
    const second = database();
    const firstRoot = claimStrictV2Execution(first, 'root');
    const otherRoot = claimStrictV2Execution(first, '../root');
    const otherDatabase = claimStrictV2Execution(second, 'root');
    try {
      expect(() => claimStrictV2Execution(first, 'root')).toThrow();
      expect(() => claimStrictV2Execution(first, '../root')).toThrow();
      expect(() => claimStrictV2Execution(second, 'root')).toThrow();
      firstRoot.assertHeld();
      otherRoot.assertHeld();
      otherDatabase.assertHeld();
    } finally {
      firstRoot.release();
      otherRoot.release();
      otherDatabase.release();
      first.close();
      second.close();
    }
  });

  it('keeps distinct root identifiers with unpaired surrogates separate', () => {
    const db = database();
    const first = claimStrictV2Execution(db, '\ud800');
    const second = claimStrictV2Execution(db, '\ud801');
    try {
      expect(() => claimStrictV2Execution(db, '\ud800')).toThrow();
      expect(() => claimStrictV2Execution(db, '\ud801')).toThrow();
    } finally {
      first.release();
      second.release();
      db.close();
    }
  });

  it('normalizes symlinks and refuses hard-linked database files', () => {
    const db = database();
    const alias = join(directories[directories.length - 1], 'alias.sqlite');
    symlinkSync(db.name, alias);
    const other = new Database(alias);
    const claim = claimStrictV2Execution(db, 'root');
    expect(() => claimStrictV2Execution(other, 'root')).toThrow();
    claim.release();
    other.close();
    linkSync(db.name, join(directories[directories.length - 1], 'hardlink.sqlite'));
    expect(() => claimStrictV2Execution(db, 'root')).toThrow(/uniquely linked/);
    db.close();
  });

  it('permanently fences a claim after the database pathname is replaced', () => {
    const db = database();
    const claim = claimStrictV2Execution(db, 'root');
    renameSync(db.name, `${db.name}.original`);
    const replacement = new Database(db.name);
    expect(() => claim.assertHeld()).toThrow();
    expect(() => claim.release()).toThrow();
    expect(() => claimStrictV2Execution(replacement, 'root')).toThrow();
    replacement.close();
    rmSync(db.name);
    renameSync(`${db.name}.original`, db.name);
    expect(() => claim.assertHeld()).toThrow(/lost/);
    expect(() => claim.release()).toThrow(/lost/);
    expect(() => claimStrictV2Execution(db, 'root')).toThrow();
    db.close();
  });

  it('permanently fences a claim after the sidecar pathname is replaced', () => {
    const db = database();
    const claim = claimStrictV2Execution(db, 'root');
    const directory = directories[directories.length - 1];
    const sidecar = `${db.name}.strict-v2-execution-${createHash('sha256')
      .update(JSON.stringify('root'), 'utf8')
      .digest('hex')}.lock`;
    renameSync(sidecar, join(directory, 'original.lock'));
    const replacement = new Database(sidecar);
    expect(() => claim.assertHeld()).toThrow();
    expect(() => claim.release()).toThrow();
    expect(() => claimStrictV2Execution(db, 'root')).toThrow();
    replacement.close();
    rmSync(sidecar);
    renameSync(join(directory, 'original.lock'), sidecar);
    expect(() => claim.assertHeld()).toThrow(/lost/);
    expect(() => claim.release()).toThrow(/lost/);
    expect(() => claimStrictV2Execution(db, 'root')).toThrow();
    db.close();
  });

  it('permanently fences a claim when its database connection closes', () => {
    const db = database();
    const path = db.name;
    const claim = claimStrictV2Execution(db, 'root');
    db.close();
    expect(() => claim.assertHeld()).toThrow();
    const reopened = new Database(path);
    expect(() => claim.assertHeld()).toThrow(/lost/);
    expect(() => claim.release()).toThrow(/lost/);
    expect(() => claimStrictV2Execution(reopened, 'root')).toThrow();
    reopened.close();
  });

  it('permanently fences a claim after a transient missing pathname', () => {
    const db = database();
    const claim = claimStrictV2Execution(db, 'root');
    renameSync(db.name, `${db.name}.original`);
    expect(() => claim.assertHeld()).toThrow();
    renameSync(`${db.name}.original`, db.name);
    expect(() => claim.assertHeld()).toThrow(/lost/);
    expect(() => claim.release()).toThrow(/lost/);
    expect(() => claimStrictV2Execution(db, 'root')).toThrow();
    db.close();
  });

  it('excludes another process and releases the lock on process death', async () => {
    const db = database();
    const owner = await start(db.name);
    expect(owner.status).toBe('acquired');
    const contender = await start(db.name);
    expect(contender.status).toBe('unavailable');
    const exited = once(owner.child, 'exit');
    owner.child.kill('SIGKILL');
    await exited;
    const next = await start(db.name);
    expect(next.status).toBe('acquired');
    const nextExit = once(next.child, 'exit');
    next.child.send('release');
    await nextExit;
    db.close();
  });

  it('isolates roots and database identities across processes, including aliases', async () => {
    const first = database();
    const firstDirectory = directories[directories.length - 1];
    const second = database();
    const alias = join(firstDirectory, 'alias.sqlite');
    symlinkSync(first.name, alias);
    const owner = await start(first.name, 'root');
    expect(owner.status).toBe('acquired');
    expect((await start(alias, 'root')).status).toBe('unavailable');
    const otherRoot = await start(alias, 'other');
    const otherDatabase = await start(second.name, 'root');
    expect(otherRoot.status).toBe('acquired');
    expect(otherDatabase.status).toBe('acquired');
    const ownerExit = once(owner.child, 'exit');
    owner.child.kill('SIGKILL');
    await ownerExit;
    const replacement = await start(alias, 'root');
    expect(replacement.status).toBe('acquired');
    expect((await start(first.name, 'other')).status).toBe('unavailable');
    expect((await start(second.name, 'root')).status).toBe('unavailable');
    for (const process of [otherRoot.child, otherDatabase.child, replacement.child]) {
      const exited = once(process, 'exit');
      process.send('release');
      await exited;
    }
    first.close();
    second.close();
  }, 15000);
});
