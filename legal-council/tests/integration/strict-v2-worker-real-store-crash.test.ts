import Database from 'better-sqlite3';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { previewResume } from '../../src/services/run-resume.js';
import { createStrictV2WorkerReadStore } from '../../src/services/strict-v2-experimental.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const workerPath = fileURLToPath(new URL('./strict-v2-worker-crash-process.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const binding = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;
const generations = {
  replay: replayStrictV2Generations,
  verify: verifyStrictV2GenerationHistory,
};

describe('strict v2 worker real-store crash boundaries', () => {
  let directory: string | undefined;
  let worker: ChildProcessWithoutNullStreams | undefined;
  let db: Database.Database | undefined;

  afterEach(async () => {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const exited = new Promise<void>((resolve) => worker!.once('exit', () => resolve()));
      worker.kill('SIGKILL');
      await exited;
    }
    worker = undefined;
    db?.close();
    db = undefined;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  async function crash(mode: string): Promise<string[]> {
    directory = mkdtempSync(join(tmpdir(), 'strict-worker-crash-'));
    const path = join(directory, 'history.sqlite');
    worker = spawn(process.execPath, [viteNodePath, workerPath, path, mode], { stdio: 'pipe' });
    const child = worker;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );
    const lines = await new Promise<string[]>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(
        () => reject(new Error(`Crash point timeout: ${stdout} ${stderr}`)),
        15000,
      );
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        const received = stdout.split('\n').filter(Boolean);
        if (received.includes(mode)) {
          clearTimeout(timer);
          resolve(received);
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
        if (!stdout.split('\n').includes(mode)) {
          clearTimeout(timer);
          reject(new Error(`Worker exited ${code}/${signal}: ${stdout} ${stderr}`));
        }
      });
    });
    expect(child.kill('SIGKILL')).toBe(true);
    expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
    worker = undefined;
    db = new Database(path);
    prepareStrictV2Writer(db);
    return lines;
  }

  const cases = [
    ['inside:dispatch', 2, 'pending', [], 0, 0, 0, false],
    ['after:dispatch', 3, 'dispatched', ['dispatch'], 0, 0, 0, false],
    ['inside:success', 3, 'dispatched', ['dispatch'], 0, 0, 0, true],
    ['after:success', 4, 'succeeded', ['dispatch', 'success'], 1, 1, 0, true],
    ['inside:failure', 3, 'dispatched', ['dispatch'], 0, 0, 0, true],
    ['after:failure', 4, 'uncertain', ['dispatch', 'failure'], 1, 0, 0, true],
    ['inside:checkpoint', 4, 'succeeded', ['dispatch', 'success'], 1, 1, 0, true],
    ['after:checkpoint', 5, null, ['dispatch', 'success'], 1, 1, 0, true],
    ['inside:finish', 5, null, ['dispatch', 'success'], 1, 1, 0, true],
    ['after:finish', 6, null, ['dispatch', 'success'], 1, 1, 1, true],
  ] as const;

  it.each(cases)(
    'preserves committed evidence at %s',
    async (
      mode,
      revision,
      progress,
      phases,
      costCount,
      transcriptCount,
      outcomeCount,
      providerCalled,
    ) => {
      const lines = await crash(mode);
      expect(lines.filter((line) => line === 'provider-called')).toHaveLength(
        providerCalled ? 1 : 0,
      );
      const scalar = (sql: string) => db!.prepare(sql).pluck().get();
      const bytes = scalar(
        "SELECT checkpoint_bytes FROM strict_v2_checkpoints WHERE child_id = 'child'",
      );
      expect(Buffer.isBuffer(bytes)).toBe(true);
      const checkpoint = JSON.parse((bytes as Buffer).toString()) as ChildCheckpoint;
      expect(checkpoint.revision).toBe(revision);
      expect(checkpoint.openTurn?.actors[0].progress.state ?? null).toBe(progress);
      expect(checkpoint.terminal?.status ?? null).toBe(outcomeCount ? 'completed' : null);
      expect(
        db!.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
      ).toEqual(phases);
      expect(scalar('SELECT COUNT(*) FROM cost_events')).toBe(costCount);
      expect(scalar('SELECT COUNT(*) FROM transcripts')).toBe(transcriptCount);
      expect(scalar('SELECT COUNT(*) FROM run_outcomes')).toBe(outcomeCount);
      if (costCount) {
        expect(scalar('SELECT cost_usd FROM cost_events')).toBe(0.000001);
      }
      if (transcriptCount) {
        expect(scalar('SELECT content FROM transcripts')).toBe('answer');
      }
      expect(
        scalar("SELECT COUNT(*) FROM strict_v2_journal WHERE operation_type = 'checkpoint'"),
      ).toBe(revision >= 5 ? 1 : 0);
      expect(scalar("SELECT COUNT(*) FROM strict_v2_journal WHERE operation_type = 'finish'")).toBe(
        outcomeCount,
      );
      expect(checkpoint.machine.turnResults).toEqual(
        revision >= 5 ? { phase: { plea: 'answer' } } : {},
      );
      expect(scalar('SELECT COUNT(*) FROM strict_v2_journal')).toBe(
        scalar('SELECT COUNT(*) FROM strict_v2_operation_receipts'),
      );
      expect(scalar("SELECT root_revision FROM strict_v2_roots WHERE root_id = 'root'")).toBe(
        scalar('SELECT COUNT(*) FROM strict_v2_journal'),
      );
      expect(scalar("SELECT status FROM runs WHERE id = 'root'")).toBe('running');
      expect(scalar("SELECT full_cap FROM strict_v2_roots WHERE root_id = 'root'")).toBe(2);
      expect(sumRunningCaps(db!)).toBe(2);
      expect(previewResume(db!, 'root').eligible).toBe(false);
      expect(db!.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db!.pragma('foreign_key_check')).toEqual([]);
      const read = () => createStrictV2WorkerReadStore(db!, binding).load('root');
      if (progress === 'dispatched' || progress === 'uncertain') {
        expect(read).toThrow();
      } else {
        expect(read()?.children[0].revision).toBe(revision);
      }

      const observed = observeStrictV2DeadOwner(db!, 'root');
      expect(observed).not.toBeNull();
      expect(recoverStrictV2DeadOwner(db!, observed!)).toBe(true);
      expect(scalar('SELECT state FROM strict_v2_attempts')).toBe('orphaned');
      expect(sumRunningCaps(db!)).toBe(2);

      const preview = previewStrictV2(
        db!,
        'root',
        binding,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
        generations,
      );
      expect(preview).toMatchObject({
        eligible: false,
        admissionAllowed: false,
        replayValid: false,
        recordedSpendUsd: null,
      });
      const decision = admitExperimentalStrictV2(
        db!,
        {
          version: 2,
          rootId: 'root',
          requestId: `after-${mode}`,
          previewToken: preview.previewToken,
          approvedCapUsd: 2,
          confirmCost: true,
          acknowledgeUncertainCharges: true,
        },
        {
          compatibility: binding,
          validate: validateStrictV2History,
          generations,
          owner: { processIdentity: 'replacement', handshakeNonceId: 'replacement-nonce' },
          operationId: `resume-after-${mode}`,
        },
        readStrictV2AdmissionBudget,
      );
      expect(decision.receipt).toMatchObject({
        decision: 'rejected',
        code: 'invalid_eligibility',
        generation: null,
      });
      expect(scalar('SELECT COUNT(*) FROM strict_v2_attempts')).toBe(1);
      expect(sumRunningCaps(db!)).toBe(2);
    },
    25000,
  );
});
