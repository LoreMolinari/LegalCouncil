import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/runs.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { readVerifiedStrictV2FinalSettlement } from '../../src/db/strict-v2-final-settlement.js';
import { settleStrictV2OfflineMock } from '../../src/db/strict-v2-root-settlement.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { verifyStrictV2FinalSettlement } from '../../src/engine/strict-validator-v2-settlement.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerScript = fileURLToPath(
  new URL('./strict-v2-real-worker-settlement-process.ts', import.meta.url),
);
const settlementScript = fileURLToPath(
  new URL('./strict-v2-settlement-crash-worker.ts', import.meta.url),
);
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };

describe('settlement crash after real strict worker execution', () => {
  it.each(['receipt', 'child', 'root'])(
    'rolls back a crash after %s and settles the same worker evidence on retry',
    async (point) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-real-worker-settlement-'));
      const path = join(directory, 'history.sqlite');
      let settling: ChildProcessWithoutNullStreams | undefined;
      let db: Database.Database | undefined;
      try {
        const worker = spawnSync(process.execPath, [viteNode, workerScript, path], {
          encoding: 'utf8',
          timeout: 15000,
        });
        expect(worker.status, worker.stderr).toBe(0);
        expect(worker.stdout).toContain('completed and drained');
        if (!worker.pid) throw new Error('Worker PID unavailable');
        const lease = {
          rootId: 'root',
          generation: 1,
          workerPid: worker.pid,
          processIdentity: 'test-process',
          handshakeNonceId: 'nonce',
        };

        db = new Database(path, { fileMustExist: true });
        prepareStrictV2Writer(db);
        const journal = db
          .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision')
          .pluck()
          .all();
        expect(journal).toEqual([
          'launch',
          'open',
          'call_dispatch',
          'call_success',
          'checkpoint',
          'finish',
          'drain',
        ]);
        expect(
          db.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
        ).toEqual(['dispatch', 'success']);
        expect(db.prepare('SELECT COUNT(*) FROM transcripts').pluck().get()).toBe(1);
        expect(db.prepare('SELECT COUNT(*) FROM cost_events').pluck().get()).toBe(1);
        expect(db.prepare('SELECT COUNT(*) FROM run_outcomes').pluck().get()).toBe(1);
        expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('drained');
        expect(sumRunningCaps(db)).toBe(2);
        db.close();
        db = undefined;

        settling = spawn(
          process.execPath,
          [viteNode, settlementScript, path, point, String(worker.pid)],
          { stdio: 'pipe' },
        );
        const child = settling;
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve, reject) => {
            child.once('error', reject);
            child.once('exit', (code, signal) => resolve({ code, signal }));
          },
        );
        void exited.catch(() => {});
        await new Promise<void>((resolve, reject) => {
          let stdout = '';
          let stderr = '';
          const timer = setTimeout(
            () => reject(new Error(`Settlement barrier timed out: ${stdout} ${stderr}`)),
            15000,
          );
          child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString();
            if (stdout.split('\n').includes(point)) {
              clearTimeout(timer);
              resolve();
            }
          });
          child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          child.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
          child.once('exit', (code, signal) => {
            if (!stdout.split('\n').includes(point)) {
              clearTimeout(timer);
              reject(new Error(`Settlement exited ${code}/${signal}: ${stdout} ${stderr}`));
            }
          });
        });
        expect(child.kill('SIGKILL')).toBe(true);
        expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
        settling = undefined;

        db = new Database(path, { fileMustExist: true });
        prepareStrictV2Writer(db);
        expect(sumRunningCaps(db)).toBe(2);
        expect(db.prepare('SELECT id, status FROM runs ORDER BY id').all()).toEqual([
          { id: 'child', status: 'running' },
          { id: 'root', status: 'running' },
        ]);
        expect(db.prepare('SELECT COUNT(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
          0,
        );
        expect(
          db
            .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision')
            .pluck()
            .all(),
        ).toEqual(journal);
        expect(db.prepare('SELECT COUNT(*) FROM transcripts').pluck().get()).toBe(1);
        expect(db.prepare('SELECT COUNT(*) FROM cost_events').pluck().get()).toBe(1);
        expect(db.prepare('SELECT COUNT(*) FROM run_outcomes').pluck().get()).toBe(1);
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);

        expect(settleStrictV2OfflineMock(db, lease, generations)).toEqual({
          status: 'completed',
          spendUsd: 0,
        });
        expect(sumRunningCaps(db)).toBe(0);
        expect(db.prepare('SELECT id, status FROM runs ORDER BY id').all()).toEqual([
          { id: 'child', status: 'completed' },
          { id: 'root', status: 'completed' },
        ]);
        expect(
          readVerifiedStrictV2FinalSettlement(
            db,
            'root',
            generations,
            verifyStrictV2FinalSettlement,
          ),
        ).toMatchObject({
          rootId: 'root',
          status: 'completed',
          workerPid: worker.pid,
        });
        expect(db.prepare('SELECT COUNT(*) FROM transcripts').pluck().get()).toBe(1);
        expect(db.prepare('SELECT COUNT(*) FROM cost_events').pluck().get()).toBe(1);
        expect(db.prepare('SELECT COUNT(*) FROM run_outcomes').pluck().get()).toBe(1);
        expect(() => settleStrictV2OfflineMock(db!, lease, generations)).toThrow();
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
      } finally {
        if (settling && settling.exitCode === null && settling.signalCode === null) {
          const exited = new Promise<void>((resolve) => settling!.once('exit', () => resolve()));
          settling.kill('SIGKILL');
          await exited;
        }
        db?.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
