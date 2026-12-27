import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';
import { previewResume } from '../../src/services/run-resume.js';
import { createStrictV2WorkerReadStore } from '../../src/services/strict-v2-experimental.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const script = fileURLToPath(new URL('./strict-v2-worker-open-crash-process.ts', import.meta.url));
const binding = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;

describe('strict worker open-turn crash boundary', () => {
  it.each(['inside', 'after'] as const)(
    '%s the commit preserves an atomic checkpoint and journal',
    async (timing) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-worker-open-crash-'));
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
        expect(worker.kill('SIGKILL')).toBe(true);
        expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
        expect(stdout).not.toContain('provider-called');

        db = new Database(path, { fileMustExist: true });
        prepareStrictV2Writer(db);
        const scalar = (sql: string) => db!.prepare(sql).pluck().get();
        const bytes = scalar('SELECT checkpoint_bytes FROM strict_v2_checkpoints');
        expect(Buffer.isBuffer(bytes)).toBe(true);
        const checkpoint = JSON.parse((bytes as Buffer).toString()) as ChildCheckpoint;
        expect(checkpoint.revision).toBe(timing === 'inside' ? 1 : 2);
        expect(checkpoint.machine.turnsTaken).toBe(timing === 'inside' ? 0 : 1);
        expect(checkpoint.openTurn?.actors[0].progress.state ?? null).toBe(
          timing === 'inside' ? null : 'pending',
        );
        expect(checkpoint.terminal).toBeNull();
        expect(
          db
            .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision')
            .pluck()
            .all(),
        ).toEqual(timing === 'inside' ? ['launch'] : ['launch', 'open']);
        expect(scalar('SELECT COUNT(*) FROM strict_v2_operation_receipts')).toBe(
          timing === 'inside' ? 1 : 2,
        );
        expect(scalar('SELECT root_revision FROM strict_v2_roots')).toBe(
          timing === 'inside' ? 1 : 2,
        );
        expect(createStrictV2WorkerReadStore(db, binding).load('root')?.children[0]).toEqual(
          checkpoint,
        );
        for (const table of [
          'strict_v2_call_receipts',
          'cost_events',
          'transcripts',
          'run_outcomes',
        ])
          expect(scalar(`SELECT COUNT(*) FROM ${table}`)).toBe(0);

        const observation = observeStrictV2DeadOwner(db, 'root');
        expect(observation).not.toBeNull();
        expect(recoverStrictV2DeadOwner(db, observation!)).toBe(true);
        expect(scalar('SELECT state FROM strict_v2_attempts')).toBe('orphaned');
        expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toEqual([]);
        expect(scalar("SELECT status FROM runs WHERE id = 'root'")).toBe('running');
        expect(sumRunningCaps(db)).toBe(2);
        expect(previewResume(db, 'root').eligible).toBe(false);
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
      } finally {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
        await exited.catch(() => {});
        db?.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    25000,
  );
});
