import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';
import { previewResume, refuseResume } from '../../src/services/run-resume.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const script = fileURLToPath(
  new URL('./strict-v2-production-child-crash-process.ts', import.meta.url),
);
const preload = fileURLToPath(
  new URL('./strict-v2-production-dispatch-race-preload.mjs', import.meta.url),
);
const contenderScript = fileURLToPath(
  new URL('./strict-v2-production-dispatch-race-contender.ts', import.meta.url),
);

function start(args: string[], env: NodeJS.ProcessEnv, entry = script) {
  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    [viteNode, entry, ...args],
    { env, stdio: 'pipe' },
  );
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
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('production dispatch crash racing another launch', () => {
  it('rolls back an in-flight dispatch and preserves the first reservation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-production-dispatch-race-'));
    const path = join(directory, 'history.sqlite');
    const ready = join(directory, 'dispatch-ready');
    const contenderReady = join(directory, 'contender-ready');
    const contenderStart = join(directory, 'contender-start');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
    for (const key of Object.keys(env)) {
      if (key.startsWith('LC_CONFIG_') || key.startsWith('LC_MOCK_')) delete env[key];
    }
    delete env.NODE_OPTIONS;
    const workers: ReturnType<typeof start>[] = [];
    let db: Database.Database | undefined;
    let workerPid: number | undefined;
    let workerExited = false;
    try {
      const seed = start([path, 'seed'], env);
      workers.push(seed);
      expect(await seed.result, seed.output().stderr).toEqual({ code: 0, signal: null });
      const ids = JSON.parse(seed.output().stdout.trim()) as { first: string; second: string };

      const contender = start(
        [path, ids.second, contenderReady, contenderStart],
        env,
        contenderScript,
      );
      workers.push(contender);
      await waitFor(() => existsSync(contenderReady), contender);

      const owner = start([path, 'launch', ids.first], {
        ...env,
        NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
        LC_TEST_DISPATCH_READY: ready,
        LC_TEST_DISPATCH_RELEASE: join(directory, 'unreleased'),
      });
      workers.push(owner);
      await waitFor(() => existsSync(ready), owner);
      workerPid = Number(readFileSync(ready, 'utf8'));
      expect(workerPid).toBeGreaterThan(0);
      expect(workerPid).not.toBe(owner.child.pid);
      expect(owner.output().stdout).toContain('accepted\n');

      db = new Database(path, { fileMustExist: true, timeout: 0 });
      prepareStrictV2Writer(db);
      expect(() => db!.exec('BEGIN IMMEDIATE')).toThrow(/database is locked/);
      expect(
        db
          .prepare('SELECT worker_pid FROM strict_v2_attempts WHERE root_id = ?')
          .pluck()
          .get(ids.first),
      ).toBe(workerPid);
      expect(sumRunningCaps(db)).toBe(1);

      writeFileSync(contenderStart, 'go');
      await waitFor(() => contender.output().stdout.includes('attempting\n'), contender);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(contender.child.exitCode).toBeNull();
      expect(contender.child.signalCode).toBeNull();
      expect(contender.output().stdout).not.toContain('accepted');

      expect(process.kill(workerPid, 'SIGKILL')).toBe(true);
      expect(await owner.result, owner.output().stderr).toEqual({ code: 0, signal: null });
      workerExited = true;
      expect(owner.output().stdout).toMatch(/reservation remains held/i);
      expect(await contender.result, contender.output().stderr).toEqual({ code: 0, signal: null });
      expect(contender.output().stdout).toContain('rejected:budget_exceeded');
      expect(contender.output().stdout).not.toContain('accepted');

      expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE root_id = ?').pluck().get(ids.first),
      ).toBe('orphaned');
      expect(readStrictV2DeadOwnerUncertainty(db, ids.first)).toEqual([]);
      expect(
        db
          .prepare('SELECT phase FROM strict_v2_call_receipts WHERE root_id = ?')
          .pluck()
          .all(ids.first),
      ).toEqual([]);
      const bytes = db
        .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints WHERE root_id = ?')
        .pluck()
        .get(ids.first) as Buffer;
      const checkpoint = JSON.parse(bytes.toString()) as ChildCheckpoint;
      expect(checkpoint.openTurn?.actors[0].progress.state).toBe('pending');
      expect(db.prepare('SELECT COUNT(*) FROM cost_events').pluck().get()).toBe(0);
      expect(db.prepare('SELECT COUNT(*) FROM transcripts').pluck().get()).toBe(0);
      expect(db.prepare('SELECT COUNT(*) FROM run_outcomes').pluck().get()).toBe(0);
      expect(db.prepare('SELECT COUNT(*) FROM strict_v2_journal').pluck().get()).toBe(
        db.prepare('SELECT COUNT(*) FROM strict_v2_operation_receipts').pluck().get(),
      );
      expect(sumRunningCaps(db)).toBe(1);
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(ids.first)).toBe(
        'running',
      );
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(ids.second)).toBe(
        'pending',
      );
      expect(
        db
          .prepare('SELECT COUNT(*) FROM strict_v2_roots WHERE root_id = ?')
          .pluck()
          .get(ids.second),
      ).toBe(0);
      expect(previewResume(db, ids.first).eligible).toBe(false);
      expect(() => refuseResume()).toThrow(/resume is unavailable/i);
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
