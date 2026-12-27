import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { insertExperimentalReceipt } from '../../src/db/strict-v2-admission-schema.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { claimStrictV2StartupIntent } from '../../src/db/strict-v2-startup-intent.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import { recordResumeRefusal } from '../../src/services/resume-service.js';
import type { StrictV2Decision } from '../../src/db/strict-v2-decisions.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(
  new URL('./strict-v2-reconciliation-race-process.ts', import.meta.url),
);
const compatibility = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;

function fixture(directory: string) {
  const path = join(directory, 'history.sqlite');
  const initial = strictV2InitialFixture(path);
  publishAcceptedActorHistory(initial.db, initial.input);
  const approval = {
    version: 2 as const,
    rootId: 'root',
    requestId: 'request',
    previewToken: previewStrictV2(
      initial.db,
      'root',
      compatibility,
      validateStrictV2History,
      readStrictV2AdmissionBudget,
    ).previewToken,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
  const nonce = claimStrictV2StartupIntent(initial.db, approval);
  return { db: initial.db, path, approval, nonce };
}

function startWorker(
  directory: string,
  path: string,
  action: string,
  approval: StrictV2Decision['approval'],
  nonce: string,
) {
  const ready = join(directory, `${action}-ready`);
  const start = join(directory, `${action}-start`);
  const inside = join(directory, `${action}-inside`);
  const release = join(directory, `${action}-release`);
  const child = spawn(
    process.execPath,
    [
      viteNode,
      workerPath,
      path,
      action,
      JSON.stringify(approval),
      nonce,
      ready,
      start,
      inside,
      release,
    ],
    { stdio: 'pipe' },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const result = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, result, ready, start, inside, release };
}

type Worker = ReturnType<typeof startWorker>;

async function waitFor(path: string, worker: Worker): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!existsSync(path)) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null)
      throw new Error(`Worker exited before barrier: ${JSON.stringify(await worker.result)}`);
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function finish(worker: Worker) {
  const timeout = setTimeout(() => worker.child.kill('SIGKILL'), 15000);
  try {
    return await worker.result;
  } finally {
    clearTimeout(timeout);
  }
}

async function cleanup(workers: Worker[], db: Database.Database, directory: string) {
  for (const worker of workers)
    if (worker.child.exitCode === null && worker.child.signalCode === null)
      worker.child.kill('SIGKILL');
  await Promise.allSettled(workers.map((worker) => worker.result));
  if (db.open) db.close();
  rmSync(directory, { recursive: true, force: true });
}

function snapshot(db: Database.Database) {
  return {
    runs: db.prepare('SELECT * FROM runs ORDER BY id').all(),
    roots: db.prepare('SELECT * FROM strict_v2_roots ORDER BY root_id').all(),
    attempts: db.prepare('SELECT * FROM strict_v2_attempts ORDER BY generation').all(),
    journal: db.prepare('SELECT * FROM strict_v2_journal ORDER BY root_revision').all(),
    decisions: db.prepare('SELECT * FROM strict_v2_resume_decisions ORDER BY request_id').all(),
    accepted: db.prepare('SELECT * FROM strict_v2_accepted_provenance ORDER BY request_id').all(),
    refusals: db.prepare('SELECT * FROM strict_v2_refusal_provenance ORDER BY request_id').all(),
    intents: db.prepare('SELECT * FROM strict_v2_startup_intents ORDER BY root_id').all(),
  };
}

describe('strict v2 exact-request reconciliation across processes', () => {
  it('waits for an in-flight admission and returns its committed acceptance', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-reconcile-admission-first-'));
    const { db, path, approval, nonce } = fixture(directory);
    const workers: Worker[] = [];
    try {
      const admission = startWorker(directory, path, 'admit-paused', approval, nonce);
      workers.push(admission);
      await waitFor(admission.ready, admission);
      writeFileSync(admission.start, 'go');
      await waitFor(admission.inside, admission);
      const reconciliation = startWorker(directory, path, 'reconcile', approval, nonce);
      workers.push(reconciliation);
      await waitFor(reconciliation.ready, reconciliation);
      writeFileSync(reconciliation.start, 'go');
      await waitFor(reconciliation.inside, reconciliation);
      db.pragma('busy_timeout = 0');
      expect(() => db.prepare('BEGIN IMMEDIATE').run()).toThrow(/locked|busy/i);
      writeFileSync(admission.release, 'go');
      const admitted = await finish(admission);
      const reconciled = await finish(reconciliation);
      expect(admitted.code, admitted.stderr).toBe(0);
      expect(reconciled.code, reconciled.stderr).toBe(0);
      const admissionResult = JSON.parse(admitted.stdout);
      expect(admissionResult).toMatchObject({
        replayed: false,
        receipt: { approval, decision: 'accepted', code: 'accepted', generation: 2 },
      });
      expect(JSON.parse(reconciled.stdout)).toEqual({
        status: 'recorded',
        admissionAllowed: false,
        receipt: admissionResult.receipt,
      });
      const after = snapshot(db);
      expect(after.attempts).toHaveLength(2);
      expect(after.attempts).toContainEqual(
        expect.objectContaining({ generation: 2, state: 'active' }),
      );
      expect(after.decisions).toHaveLength(1);
      expect(after.accepted).toHaveLength(1);
      expect(after.refusals).toEqual([]);
      expect(after.intents).toEqual([]);
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      await cleanup(workers, db, directory);
    }
  }, 45000);

  it('commits a refusal before a waiting admission and fences the stale nonce', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-reconcile-refusal-first-'));
    const { db, path, approval, nonce } = fixture(directory);
    const workers: Worker[] = [];
    try {
      expect(sumRunningCaps(db)).toBe(0);
      const admission = startWorker(directory, path, 'admit', approval, nonce);
      const reconciliation = startWorker(directory, path, 'reconcile', approval, nonce);
      workers.push(admission, reconciliation);
      await Promise.all(workers.map((worker) => waitFor(worker.ready, worker)));
      writeFileSync(reconciliation.start, 'go');
      const reconciled = await finish(reconciliation);
      expect(reconciled.code, reconciled.stderr).toBe(0);
      expect(JSON.parse(reconciled.stdout)).toMatchObject({
        status: 'recorded',
        admissionAllowed: false,
        receipt: {
          approval,
          decision: 'rejected',
          code: 'admission_unavailable',
          generation: null,
        },
      });
      const after = snapshot(db);
      expect(after.attempts).toHaveLength(1);
      expect(after.decisions).toHaveLength(1);
      expect(after.accepted).toEqual([]);
      expect(after.refusals).toHaveLength(1);
      expect(after.intents).toEqual([]);
      writeFileSync(admission.start, 'go');
      expect(await finish(admission)).toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/intent mismatch/),
      });
      expect(snapshot(db)).toEqual(after);
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      await cleanup(workers, db, directory);
    }
  }, 45000);

  it.each(['unverified', 'conflict'] as const)(
    'retains the exact startup intent and blocks competing claims for %s evidence',
    async (kind) => {
      const directory = mkdtempSync(join(tmpdir(), `strict-reconcile-${kind}-`));
      const { db, path, approval, nonce } = fixture(directory);
      const workers: Worker[] = [];
      try {
        if (kind === 'unverified') {
          insertExperimentalReceipt(db, {
            approval,
            decision: 'accepted',
            code: 'accepted',
            generation: 1,
            decidedAt: 'now',
          });
        } else {
          const { version: _version, rootId, ...publicApproval } = approval;
          recordResumeRefusal(db, rootId, publicApproval);
        }
        const before = snapshot(db);
        expect(before.intents).toEqual([
          expect.objectContaining({ root_id: 'root', request_id: 'request', nonce }),
        ]);
        const terms = kind === 'conflict' ? { ...approval, previewToken: 'different' } : approval;
        const reconciliation = startWorker(directory, path, 'reconcile', terms, nonce);
        workers.push(reconciliation);
        await waitFor(reconciliation.ready, reconciliation);
        writeFileSync(reconciliation.start, 'go');
        const result = await finish(reconciliation);
        expect(result.code, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ status: kind, admissionAllowed: false });
        expect(snapshot(db)).toEqual(before);
        const competitor = startWorker(
          directory,
          path,
          'claim',
          { ...approval, requestId: 'other' },
          nonce,
        );
        workers.push(competitor);
        await waitFor(competitor.ready, competitor);
        writeFileSync(competitor.start, 'go');
        expect(await finish(competitor)).toMatchObject({
          code: 1,
          stderr: expect.stringMatching(/unresolved/),
        });
        expect(snapshot(db)).toEqual(before);
        expect(sumRunningCaps(db)).toBe(0);
      } finally {
        await cleanup(workers, db, directory);
      }
    },
    45000,
  );
});
