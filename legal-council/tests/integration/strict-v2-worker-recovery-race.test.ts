import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { previewResume } from '../../src/services/run-resume.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const script = fileURLToPath(
  new URL('./strict-v2-worker-recovery-race-process.ts', import.meta.url),
);

function start(path: string, role: string, release: string) {
  const child = spawn(process.execPath, [viteNode, script, path, role, release], { stdio: 'pipe' });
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

async function waitFor(worker: ReturnType<typeof start>, line: string) {
  const deadline = Date.now() + 15000;
  while (!worker.output().stdout.split('\n').includes(line)) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(`Missing ${line}: ${JSON.stringify(worker.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('strict worker dispatch racing dead-owner recovery', () => {
  it.each(['rollback', 'commit'] as const)(
    '%s rechecks a recovery observation taken before dispatch commits',
    async (outcome) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-worker-recovery-race-'));
      const path = join(directory, 'history.sqlite');
      const release = join(directory, 'release');
      const workers: ReturnType<typeof start>[] = [];
      let db: Database.Database | undefined;
      try {
        const worker = start(path, 'worker', release);
        workers.push(worker);
        await waitFor(worker, 'dispatch-uncommitted');
        const role = outcome === 'rollback' ? 'recovery-retry' : 'recovery';
        const recovery = start(path, role, release);
        workers.push(recovery);
        await waitFor(recovery, 'observed:2');
        await waitFor(recovery, 'attempting');
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(recovery.child.exitCode).toBeNull();
        expect(recovery.output().stdout).not.toContain('recovered:');

        if (outcome === 'commit') {
          writeFileSync(release, 'release');
          await waitFor(worker, 'provider-entered');
          expect(await recovery.result, recovery.output().stderr).toEqual({
            code: 0,
            signal: null,
          });
          expect(recovery.output().stdout).toContain('recovered:false\n');
        }
        expect(worker.child.kill('SIGKILL')).toBe(true);
        expect(await worker.result).toEqual({ code: null, signal: 'SIGKILL' });
        if (outcome === 'rollback') {
          expect(await recovery.result, recovery.output().stderr).toEqual({
            code: 0,
            signal: null,
          });
          expect(recovery.output().stdout).toContain('recovered:true\n');
          expect(worker.output().stdout).not.toContain('provider-entered');
        }

        db = new Database(path, { fileMustExist: true });
        prepareStrictV2Writer(db);
        const scalar = (sql: string) => db!.prepare(sql).pluck().get();
        if (outcome === 'commit') {
          expect(scalar('SELECT state FROM strict_v2_attempts')).toBe('active');
          const observation = observeStrictV2DeadOwner(db, 'root');
          expect(observation?.rootRevision).toBe(3);
          expect(recoverStrictV2DeadOwner(db, observation!)).toBe(true);
        }
        expect(scalar('SELECT state FROM strict_v2_attempts')).toBe('orphaned');
        expect(
          db.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
        ).toEqual(outcome === 'commit' ? ['dispatch'] : []);
        const bytes = scalar('SELECT checkpoint_bytes FROM strict_v2_checkpoints');
        expect(Buffer.isBuffer(bytes)).toBe(true);
        const checkpoint = JSON.parse((bytes as Buffer).toString()) as ChildCheckpoint;
        expect(checkpoint.revision).toBe(outcome === 'commit' ? 3 : 2);
        expect(checkpoint.openTurn?.actors[0].progress.state).toBe(
          outcome === 'commit' ? 'dispatched' : 'pending',
        );
        expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toHaveLength(
          outcome === 'commit' ? 1 : 0,
        );
        expect(scalar('SELECT COUNT(*) FROM cost_events')).toBe(0);
        expect(scalar('SELECT COUNT(*) FROM transcripts')).toBe(0);
        expect(scalar('SELECT COUNT(*) FROM run_outcomes')).toBe(0);
        expect(scalar('SELECT COUNT(*) FROM strict_v2_journal')).toBe(
          scalar('SELECT COUNT(*) FROM strict_v2_operation_receipts'),
        );
        expect(scalar("SELECT status FROM runs WHERE id = 'root'")).toBe('running');
        expect(sumRunningCaps(db)).toBe(2);
        expect(previewResume(db, 'root').eligible).toBe(false);
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
      } finally {
        for (const { child } of workers)
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await Promise.allSettled(workers.map(({ result }) => result));
        if (db?.open) db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
