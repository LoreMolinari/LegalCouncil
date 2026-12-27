import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { settleStrictV2OfflineMock } from '../../src/db/strict-v2-root-settlement.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { previewResume, refuseResume } from '../../src/services/run-resume.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const script = fileURLToPath(
  new URL('./strict-v2-lifecycle-drain-crash-process.ts', import.meta.url),
);
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };

describe('lifecycle-owned mock transport drain crash', () => {
  it.each(['inside', 'after'] as const)(
    'retains the reservation when killed %s drain publication',
    async (timing) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-lifecycle-drain-crash-'));
      const path = join(directory, 'history.sqlite');
      const worker = spawn(process.execPath, [viteNode, script, path, timing], { stdio: 'pipe' });
      let stdout = '';
      let stderr = '';
      worker.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      worker.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          worker.once('error', reject);
          worker.once('close', (code, signal) => resolve({ code, signal }));
        },
      );
      void exited.catch(() => {});
      let db: Database.Database | undefined;
      try {
        const deadline = Date.now() + 15000;
        while (!stdout.split('\n').includes(timing)) {
          if (worker.exitCode !== null || worker.signalCode !== null || Date.now() > deadline)
            throw new Error(`Missing ${timing} barrier: ${stdout} ${stderr}`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(worker.pid).toBeDefined();
        expect(worker.kill('SIGKILL')).toBe(true);
        expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });

        db = new Database(path, { fileMustExist: true });
        prepareStrictV2Writer(db);
        const scalar = (sql: string) => db!.prepare(sql).pluck().get();
        expect(
          db.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
        ).toEqual(['dispatch', 'success']);
        expect(scalar('SELECT COUNT(*) FROM transcripts')).toBe(1);
        expect(scalar('SELECT COUNT(*) FROM cost_events')).toBe(1);
        expect(scalar('SELECT COUNT(*) FROM run_outcomes')).toBe(1);
        expect(
          db
            .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision')
            .pluck()
            .all(),
        ).toEqual([
          'launch',
          'open',
          'call_dispatch',
          'call_success',
          'checkpoint',
          'finish',
          ...(timing === 'after' ? ['drain'] : []),
        ]);
        expect(scalar('SELECT COUNT(*) FROM strict_v2_journal')).toBe(
          scalar('SELECT COUNT(*) FROM strict_v2_operation_receipts'),
        );
        expect(scalar('SELECT state FROM strict_v2_attempts')).toBe(
          timing === 'inside' ? 'active' : 'drained',
        );
        expect(sumRunningCaps(db)).toBe(2);
        expect(previewResume(db, 'root').eligible).toBe(false);
        expect(() => refuseResume()).toThrow(/resume is unavailable/i);

        const lease = {
          rootId: 'root',
          generation: 1,
          workerPid: worker.pid!,
          processIdentity: 'test-process',
          handshakeNonceId: 'nonce',
        };
        if (timing === 'inside') {
          expect(() => settleStrictV2OfflineMock(db!, lease, generations)).toThrow();
          expect(sumRunningCaps(db)).toBe(2);
          const observation = observeStrictV2DeadOwner(db, 'root');
          expect(observation).not.toBeNull();
          expect(recoverStrictV2DeadOwner(db, observation!)).toBe(true);
          expect(scalar('SELECT state FROM strict_v2_attempts')).toBe('orphaned');
          expect(() => settleStrictV2OfflineMock(db!, lease, generations)).toThrow();
          expect(sumRunningCaps(db)).toBe(2);
        } else {
          expect(observeStrictV2DeadOwner(db, 'root')).toBeNull();
          expect(settleStrictV2OfflineMock(db, lease, generations)).toEqual({
            status: 'completed',
            spendUsd: 0,
          });
          expect(sumRunningCaps(db)).toBe(0);
          expect(scalar('SELECT COUNT(*) FROM strict_v2_final_settlements')).toBe(1);
        }
        expect(scalar('SELECT COUNT(*) FROM transcripts')).toBe(1);
        expect(scalar('SELECT COUNT(*) FROM cost_events')).toBe(1);
        expect(scalar('SELECT COUNT(*) FROM run_outcomes')).toBe(1);
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
      } finally {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
        await exited.catch(() => {});
        db?.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
