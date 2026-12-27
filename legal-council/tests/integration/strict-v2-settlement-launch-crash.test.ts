import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/runs.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';

const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const settlementWorker = fileURLToPath(
  new URL('./strict-v2-settlement-crash-worker.ts', import.meta.url),
);
const launchWorker = fileURLToPath(
  new URL('./strict-v2-settlement-launch-worker.ts', import.meta.url),
);

function startWorker(script: string, args: string[]) {
  const child = spawn(process.execPath, [viteNodePath, script, ...args], { stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const result = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  return { child, result, output: () => ({ stdout, stderr }) };
}

async function waitFor(predicate: () => boolean, worker: ReturnType<typeof startWorker>) {
  const deadline = Date.now() + 15000;
  while (!predicate()) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(`Worker did not reach barrier: ${JSON.stringify(worker.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('offline settlement crash with a waiting launch', () => {
  it('retains the reservation and refuses the launch after an uncommitted release rolls back', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-launch-'));
    const path = join(directory, 'history.sqlite');
    const ready = join(directory, 'ready');
    const start = join(directory, 'start');
    const workers: ReturnType<typeof startWorker>[] = [];
    let db: Database.Database | undefined;
    try {
      const owner = spawnSync(
        process.execPath,
        [viteNodePath, settlementWorker, path, 'fixture-terminal'],
        { encoding: 'utf8', timeout: 15000 },
      );
      if (owner.status !== 0 || !owner.pid)
        throw new Error(`Settlement fixture failed: ${owner.stderr}`);
      const fixture = spawnSync(
        process.execPath,
        [viteNodePath, launchWorker, path, 'fixture', ready, start],
        { encoding: 'utf8', timeout: 15000 },
      );
      if (fixture.status !== 0) throw new Error(`Launch fixture failed: ${fixture.stderr}`);

      const contender = startWorker(launchWorker, [path, 'launch', ready, start]);
      workers.push(contender);
      await waitFor(() => existsSync(ready), contender);
      const settling = startWorker(settlementWorker, [path, 'root', String(owner.pid)]);
      workers.push(settling);
      await waitFor(() => settling.output().stdout.includes('root\n'), settling);
      writeFileSync(start, 'go');
      await waitFor(() => contender.output().stdout.includes('attempting\n'), contender);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(contender.child.exitCode).toBeNull();
      expect(contender.child.signalCode).toBeNull();

      expect(settling.child.kill('SIGKILL')).toBe(true);
      expect(await settling.result).toEqual({ code: null, signal: 'SIGKILL' });
      expect(await contender.result, contender.output().stderr).toEqual({ code: 1, signal: null });
      expect(contender.output().stderr).toMatch(/global budget exceeded/i);
      expect(contender.output().stdout).not.toContain('accepted');

      db = new Database(path, { fileMustExist: true });
      prepareStrictV2Writer(db);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare('SELECT id, status FROM runs ORDER BY id').all()).toEqual([
        { id: 'child', status: 'running' },
        { id: 'other', status: 'pending' },
        { id: 'root', status: 'running' },
      ]);
      expect(db.prepare('SELECT COUNT(*) FROM strict_v2_final_settlements').pluck().get()).toBe(0);
      expect(
        db.prepare("SELECT COUNT(*) FROM strict_v2_roots WHERE root_id = 'other'").pluck().get(),
      ).toBe(0);
    } finally {
      for (const { child } of workers)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(workers.map(({ result }) => result));
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);
});
