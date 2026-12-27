import Database from 'better-sqlite3';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';
import { previewResume, refuseResume } from '../../src/services/run-resume.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const workerPath = fileURLToPath(
  new URL('./strict-v2-dispatch-owner-crash-worker.ts', import.meta.url),
);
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

describe('strict v2 dispatch owner crash', () => {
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

  it('retains uncertainty and the reservation after a provider-entry crash', async () => {
    directory = mkdtempSync(join(tmpdir(), 'strict-dispatch-owner-crash-'));
    const path = join(directory, 'history.sqlite');
    worker = spawn(process.execPath, [viteNodePath, workerPath, path], { stdio: 'pipe' });
    const child = worker;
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
        () => reject(new Error(`Worker timed out: ${stdout} ${stderr}`)),
        15000,
      );
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.split('\n').includes('provider-entered')) {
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
        if (!stdout.split('\n').includes('provider-entered')) {
          clearTimeout(timer);
          reject(new Error(`Worker exited ${code}/${signal}: ${stdout} ${stderr}`));
        }
      });
    });

    db = new Database(path);
    prepareStrictV2Writer(db);
    const observed = observeStrictV2DeadOwner(db, 'root');
    expect(observed).not.toBeNull();
    expect(observed!.workerPid).toBe(child.pid);
    expect(recoverStrictV2DeadOwner(db, observed!)).toBe(false);
    expect(sumRunningCaps(db)).toBe(2);
    expect(db.prepare('SELECT phase FROM strict_v2_call_receipts').pluck().all()).toEqual([
      'dispatch',
    ]);

    expect(child.kill('SIGKILL')).toBe(true);
    expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
    worker = undefined;
    db.close();
    db = new Database(path);
    prepareStrictV2Writer(db);
    expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
    expect(recoverStrictV2DeadOwner(db, observed!)).toBe(false);
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('orphaned');
    expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toEqual([
      {
        childId: 'child',
        turnOrdinal: 1,
        actorIndex: 0,
        callId: expect.any(String),
        source: 'dispatch',
      },
    ]);
    expect(db.prepare('SELECT COUNT(*) FROM cost_events').pluck().get()).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM transcripts').pluck().get()).toBe(0);
    expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual({
      status: 'running',
      cost_cap_usd: 2,
    });
    expect(sumRunningCaps(db)).toBe(2);
    expect(previewResume(db, 'root').eligible).toBe(false);
    expect(() => refuseResume()).toThrow(/resume is unavailable/i);

    const preview = previewStrictV2(
      db,
      'root',
      binding,
      validateStrictV2History,
      readStrictV2AdmissionBudget,
      generations,
    );
    expect(preview).toMatchObject({ eligible: false, admissionAllowed: false, replayValid: false });
    const decision = admitExperimentalStrictV2(
      db,
      {
        version: 2,
        rootId: 'root',
        requestId: 'after-provider-crash',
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
        operationId: 'resume-after-provider-crash',
      },
      readStrictV2AdmissionBudget,
    );
    expect(decision.receipt).toMatchObject({
      decision: 'rejected',
      code: 'invalid_eligibility',
      generation: null,
    });
    expect(db.prepare('SELECT COUNT(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
    expect(db.prepare('SELECT phase FROM strict_v2_call_receipts').pluck().all()).toEqual([
      'dispatch',
    ]);
    expect(sumRunningCaps(db)).toBe(2);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db.pragma('foreign_key_check')).toEqual([]);

    db.close();
    db = new Database(path);
    expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toHaveLength(1);
    expect(sumRunningCaps(db)).toBe(2);
  }, 25000);
});
