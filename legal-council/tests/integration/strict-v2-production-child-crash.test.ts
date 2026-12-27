import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';
import { previewResume, refuseResume } from '../../src/services/run-resume.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const script = fileURLToPath(
  new URL('./strict-v2-production-child-crash-process.ts', import.meta.url),
);

function start(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [viteNode, script, ...args], { env, stdio: 'pipe' });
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
  void result.catch(() => {});
  return { child, result, output: () => ({ stdout, stderr }) };
}

async function waitFor(predicate: () => boolean, worker: ReturnType<typeof start>) {
  const deadline = Date.now() + 20000;
  while (!predicate()) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(`Process did not reach barrier: ${JSON.stringify(worker.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('production strict launch child crash', () => {
  it('retains the in-flight reservation against a second production launch', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-production-child-crash-'));
    const path = join(directory, 'history.sqlite');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
    for (const key of Object.keys(env)) {
      if (key.startsWith('LC_CONFIG_') || key.startsWith('LC_MOCK_')) delete env[key];
    }
    env.LC_MOCK_TEST_GATE = join(directory, 'unreleased');
    const workers: ReturnType<typeof start>[] = [];
    let db: Database.Database | undefined;
    let workerPid: number | undefined;
    let workerExited = false;
    try {
      const seed = start([path, 'seed'], env);
      workers.push(seed);
      expect(await seed.result, seed.output().stderr).toEqual({ code: 0, signal: null });
      const ids = JSON.parse(seed.output().stdout.trim()) as { first: string; second: string };

      const owner = start([path, 'launch', ids.first], env);
      workers.push(owner);
      await waitFor(() => owner.output().stdout.includes('accepted\n'), owner);
      db = new Database(path, { fileMustExist: true });
      prepareStrictV2Writer(db);
      await waitFor(() => {
        const phases = db!
          .prepare('SELECT phase FROM strict_v2_call_receipts WHERE root_id = ? ORDER BY rowid')
          .pluck()
          .all(ids.first);
        return JSON.stringify(phases) === JSON.stringify(['dispatch', 'success', 'dispatch']);
      }, owner);
      const attempt = db
        .prepare('SELECT worker_pid, state FROM strict_v2_attempts WHERE root_id = ?')
        .get(ids.first) as { worker_pid: number; state: string };
      workerPid = attempt.worker_pid;
      expect(attempt.state).toBe('active');
      expect(workerPid).toBeGreaterThan(0);
      expect(workerPid).not.toBe(owner.child.pid);
      expect(sumRunningCaps(db)).toBe(1);
      expect(process.kill(workerPid, 'SIGKILL')).toBe(true);
      expect(await owner.result, owner.output().stderr).toEqual({ code: 0, signal: null });
      workerExited = true;
      expect(owner.output().stdout).toMatch(/reservation remains held/i);

      expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE root_id = ?').pluck().get(ids.first),
      ).toBe('orphaned');
      expect(readStrictV2DeadOwnerUncertainty(db, ids.first)).toHaveLength(1);
      expect(previewResume(db, ids.first).eligible).toBe(false);
      expect(() => refuseResume()).toThrow(/resume is unavailable/i);

      const contender = start([path, 'launch', ids.second], env);
      workers.push(contender);
      expect(await contender.result, contender.output().stderr).toEqual({ code: 0, signal: null });
      expect(contender.output().stdout).toContain('"code":"budget_exceeded"');
      expect(contender.output().stdout).not.toContain('accepted\n');
      expect(sumRunningCaps(db)).toBe(1);
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(ids.first)).toBe(
        'running',
      );
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(ids.second)).toBe(
        'pending',
      );
      expect(
        db
          .prepare('SELECT COUNT(*) FROM strict_v2_attempts WHERE root_id = ?')
          .pluck()
          .get(ids.first),
      ).toBe(1);
      expect(
        db
          .prepare('SELECT COUNT(*) FROM strict_v2_roots WHERE root_id = ?')
          .pluck()
          .get(ids.second),
      ).toBe(0);
      expect(
        db
          .prepare('SELECT phase FROM strict_v2_call_receipts WHERE root_id = ? ORDER BY rowid')
          .pluck()
          .all(ids.first),
      ).toEqual(['dispatch', 'success', 'dispatch']);
      expect(db.prepare('SELECT COUNT(*) FROM transcripts').pluck().get()).toBe(1);
      expect(db.prepare('SELECT COUNT(*) FROM cost_events').pluck().get()).toBe(1);
      expect(db.prepare('SELECT COUNT(*) FROM strict_v2_final_settlements').pluck().get()).toBe(0);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      if (workerPid && !workerExited) {
        try {
          process.kill(workerPid, 'SIGKILL');
        } catch {
          // The worker has already exited.
        }
      }
      for (const { child } of workers)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(workers.map(({ result }) => result));
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60000);
});
