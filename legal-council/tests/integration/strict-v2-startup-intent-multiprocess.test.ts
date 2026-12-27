import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { inspectStrictV2AtomicAcceptedReceipt } from '../../src/db/strict-v2-accepted-receipt.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { closeStrictV2Reconciliation } from '../../src/db/strict-v2-reconciliation-barrier.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(new URL('./strict-v2-startup-intent-process.ts', import.meta.url));
const compatibility = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;

function startWorker(
  path: string,
  action: string,
  token: string,
  requestId: string,
  ready: string,
  start: string,
  noncePath: string,
) {
  const child = spawn(
    process.execPath,
    [viteNode, workerPath, path, action, token, requestId, ready, start, noncePath],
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
  return { child, result, ready };
}

async function waitReady(worker: ReturnType<typeof startWorker>) {
  const deadline = Date.now() + 15000;
  while (!existsSync(worker.ready)) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null)
      throw new Error(`Startup worker exited: ${JSON.stringify(await worker.result)}`);
    if (Date.now() > deadline) throw new Error('Startup worker timed out at barrier');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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

describe('v15 startup intent across processes', () => {
  it('survives a parent crash, blocks competitors, and fences a late child after exact reconciliation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-startup-crash-'));
    const path = join(directory, 'history.sqlite');
    const fixture = strictV2InitialFixture(path);
    let db: Database.Database = fixture.db;
    const workers: ReturnType<typeof startWorker>[] = [];
    try {
      publishAcceptedActorHistory(db, fixture.input);
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'original',
        previewToken: previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ).previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const before = snapshot(db);
      expect(sumRunningCaps(db)).toBe(0);
      db.close();
      const noncePath = join(directory, 'nonce');
      const owner = startWorker(
        path,
        'claim-and-wait',
        approval.previewToken,
        approval.requestId,
        join(directory, 'owner-ready'),
        join(directory, 'owner-start'),
        noncePath,
      );
      workers.push(owner);
      await waitReady(owner);
      const nonce = readFileSync(noncePath, 'utf8');
      const late = startWorker(
        path,
        'admit',
        approval.previewToken,
        approval.requestId,
        join(directory, 'late-ready'),
        join(directory, 'late-start'),
        noncePath,
      );
      workers.push(late);
      await waitReady(late);
      expect(owner.child.kill('SIGKILL')).toBe(true);
      expect(await owner.result).toMatchObject({ code: null, signal: 'SIGKILL' });

      db = new Database(path, { fileMustExist: true });
      prepareStrictV2Writer(db);
      const afterCrash = snapshot(db);
      expect(afterCrash.intents).toEqual([
        expect.objectContaining({ root_id: 'root', request_id: 'original', nonce }),
      ]);
      expect({ ...afterCrash, intents: [] }).toEqual(before);
      expect(inspectStrictV2AtomicAcceptedReceipt(db, approval)).toEqual({
        status: 'pending_or_unknown',
        admissionAllowed: false,
      });
      const competing = startWorker(
        path,
        'claim',
        approval.previewToken,
        'competitor',
        join(directory, 'competitor-ready'),
        join(directory, 'competitor-start'),
        noncePath,
      );
      workers.push(competing);
      await waitReady(competing);
      writeFileSync(join(directory, 'competitor-start'), 'go');
      expect(await competing.result).toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/unresolved/),
      });
      expect(snapshot(db)).toEqual(afterCrash);

      expect(closeStrictV2Reconciliation(db, approval)).toMatchObject({
        status: 'recorded',
        receipt: { approval, decision: 'rejected', code: 'admission_unavailable' },
      });
      const reconciled = snapshot(db);
      expect(reconciled.intents).toEqual([]);
      expect(reconciled.decisions).toHaveLength(1);
      expect(reconciled.refusals).toHaveLength(1);
      writeFileSync(join(directory, 'late-start'), 'go');
      expect(await late.result).toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/intent mismatch/),
      });
      expect(snapshot(db)).toEqual(reconciled);
      expect(sumRunningCaps(db)).toBe(0);

      const next = startWorker(
        path,
        'claim',
        approval.previewToken,
        'competitor',
        join(directory, 'next-ready'),
        join(directory, 'next-start'),
        noncePath,
      );
      workers.push(next);
      await waitReady(next);
      writeFileSync(join(directory, 'next-start'), 'go');
      const nextResult = await next.result;
      expect(nextResult.code, nextResult.stderr).toBe(0);
      expect(JSON.parse(nextResult.stdout).nonce).not.toBe(nonce);
      expect(snapshot(db).intents).toEqual([
        expect.objectContaining({
          request_id: 'competitor',
          nonce: JSON.parse(nextResult.stdout).nonce,
        }),
      ]);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      for (const worker of workers)
        if (worker.child.exitCode === null && worker.child.signalCode === null)
          worker.child.kill('SIGKILL');
      await Promise.allSettled(workers.map((worker) => worker.result));
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);

  it('serializes simultaneous competing claims and atomically consumes the winner on admission', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-startup-race-'));
    const path = join(directory, 'history.sqlite');
    const fixture = strictV2InitialFixture(path);
    let db: Database.Database = fixture.db;
    const workers: ReturnType<typeof startWorker>[] = [];
    try {
      publishAcceptedActorHistory(db, fixture.input);
      const token = previewStrictV2(
        db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
      ).previewToken;
      const before = snapshot(db);
      db.close();
      const start = join(directory, 'race-start');
      const noncePath = join(directory, 'nonce');
      for (const requestId of ['first', 'second']) {
        workers.push(
          startWorker(
            path,
            'claim',
            token,
            requestId,
            join(directory, `${requestId}-ready`),
            start,
            noncePath,
          ),
        );
      }
      await Promise.all(workers.map(waitReady));
      writeFileSync(start, 'go');
      const results = await Promise.all(workers.map((worker) => worker.result));
      const winnerIndex = results.findIndex((result) => result.code === 0);
      expect(winnerIndex).toBeGreaterThanOrEqual(0);
      expect(results.filter((result) => result.code === 0)).toHaveLength(1);
      expect(results[1 - winnerIndex]).toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/unresolved/),
      });
      const requestId = ['first', 'second'][winnerIndex];
      const nonce = JSON.parse(results[winnerIndex].stdout).nonce as string;
      writeFileSync(noncePath, nonce);
      db = new Database(path, { fileMustExist: true });
      prepareStrictV2Writer(db);
      const claimed = snapshot(db);
      expect({ ...claimed, intents: [] }).toEqual(before);
      expect(claimed.intents).toEqual([expect.objectContaining({ request_id: requestId, nonce })]);

      const admission = startWorker(
        path,
        'admit',
        token,
        requestId,
        join(directory, 'admit-ready'),
        join(directory, 'admit-start'),
        noncePath,
      );
      workers.push(admission);
      await waitReady(admission);
      writeFileSync(join(directory, 'admit-start'), 'go');
      const admissionResult = await admission.result;
      expect(admissionResult.code, admissionResult.stderr).toBe(0);
      expect(JSON.parse(admissionResult.stdout)).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2, approval: { requestId } },
      });
      const committed = snapshot(db);
      expect(committed.intents).toEqual([]);
      expect(committed.attempts).toHaveLength(2);
      expect(committed.decisions).toHaveLength(1);
      expect(committed.accepted).toHaveLength(1);
      expect(committed.refusals).toHaveLength(0);
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      for (const worker of workers)
        if (worker.child.exitCode === null && worker.child.signalCode === null)
          worker.child.kill('SIGKILL');
      await Promise.allSettled(workers.map((worker) => worker.result));
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);
});
