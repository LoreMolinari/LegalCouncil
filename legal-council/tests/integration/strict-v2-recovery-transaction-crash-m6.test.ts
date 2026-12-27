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
import { previewResume } from '../../src/services/run-resume.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const ownerScript = fileURLToPath(new URL('../db/strict-v2-dead-owner-worker.ts', import.meta.url));
const recoveryScript = fileURLToPath(
  new URL('./strict-v2-recovery-transaction-crash-m6-worker.ts', import.meta.url),
);
const tables = [
  'runs',
  'strict_v2_roots',
  'strict_v2_attempts',
  'strict_v2_checkpoints',
  'strict_v2_journal',
  'strict_v2_operation_receipts',
  'strict_v2_call_receipts',
  'strict_v2_resume_decisions',
  'cost_events',
  'transcripts',
  'run_outcomes',
] as const;

function start(script: string, args: string[]) {
  const child = spawn(process.execPath, [viteNode, script, ...args], { stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const result = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  void result.catch(() => {});
  return { child, result, output: () => ({ stdout, stderr }) };
}

async function waitFor(worker: ReturnType<typeof start>, line: string): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!worker.output().stdout.split('\n').includes(line)) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(`Missing ${line}: ${JSON.stringify(worker.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function evidence(db: Database.Database): string {
  return JSON.stringify(tables.map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]));
}

describe('strict recovery transaction crash gate', () => {
  it.each(['journal', 'receipt', 'attempt', 'root'] as const)(
    'rolls back a killed recovery after the %s write and safely retries',
    async (boundary) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-recovery-transaction-m6-'));
      const path = join(directory, 'history.db');
      const workers: ReturnType<typeof start>[] = [];
      let db: Database.Database | undefined;
      try {
        const owner = start(ownerScript, [path, 'dispatch']);
        workers.push(owner);
        await waitFor(owner, 'ready');
        expect(owner.child.kill('SIGKILL')).toBe(true);
        expect(await owner.result).toEqual({ code: null, signal: 'SIGKILL' });

        db = new Database(path, { fileMustExist: true });
        prepareStrictV2Writer(db);
        const before = evidence(db);
        expect(db.prepare('SELECT phase FROM strict_v2_call_receipts').pluck().all()).toEqual([
          'dispatch',
        ]);
        expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
        expect(sumRunningCaps(db)).toBe(2);
        db.close();
        db = undefined;

        const recovery = start(recoveryScript, [path, boundary]);
        workers.push(recovery);
        await waitFor(recovery, `at:${boundary}`);
        expect(recovery.child.kill('SIGKILL')).toBe(true);
        expect(await recovery.result).toEqual({ code: null, signal: 'SIGKILL' });

        db = new Database(path, { fileMustExist: true });
        prepareStrictV2Writer(db);
        expect(evidence(db)).toBe(before);
        expect(sumRunningCaps(db)).toBe(2);
        expect(previewResume(db, 'root').eligible).toBe(false);
        expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
        expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('orphaned');
        expect(
          db
            .prepare(
              "SELECT count(*) FROM strict_v2_journal WHERE operation_id LIKE 'recovery-v2:%'",
            )
            .pluck()
            .get(),
        ).toBe(1);
        expect(
          db
            .prepare(
              "SELECT count(*) FROM strict_v2_operation_receipts WHERE operation_id LIKE 'recovery-v2:%'",
            )
            .pluck()
            .get(),
        ).toBe(1);
        expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toEqual([
          { childId: 'child', turnOrdinal: 1, actorIndex: 0, callId: 'call', source: 'dispatch' },
        ]);
        expect(sumRunningCaps(db)).toBe(2);
        expect(previewResume(db, 'root').eligible).toBe(false);
        const recovered = evidence(db);
        expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
        expect(evidence(db)).toBe(recovered);
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
        db.close();
        db = new Database(path, { fileMustExist: true });
        expect(evidence(db)).toBe(recovered);
        expect(sumRunningCaps(db)).toBe(2);
        expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toHaveLength(1);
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
