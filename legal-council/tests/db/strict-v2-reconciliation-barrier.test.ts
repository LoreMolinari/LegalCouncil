import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { insertExperimentalReceipt } from '../../src/db/strict-v2-admission-schema.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { closeStrictV2Reconciliation } from '../../src/db/strict-v2-reconciliation-barrier.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const inputs = {
  compatibility,
  validate: validateStrictV2History,
  generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
  owner: { processIdentity: 'test-owner', handshakeNonceId: 'test-nonce' },
  operationId: 'test-resume',
};

function ready(path: string) {
  const fixture = strictV2InitialFixture(path);
  publishAcceptedActorHistory(fixture.db, fixture.input);
  const approval = {
    version: 2 as const,
    rootId: 'root',
    requestId: 'request',
    previewToken: previewStrictV2(
      fixture.db,
      'root',
      compatibility,
      validateStrictV2History,
      readStrictV2AdmissionBudget,
    ).previewToken,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
  return { ...fixture, approval };
}

async function startWorker(path: string, mode: string, token: string) {
  const workerPath = fileURLToPath(
    new URL('./strict-v2-admission-crash-worker.ts', import.meta.url),
  );
  const viteNode = fileURLToPath(
    new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
  );
  const child = spawn(process.execPath, [viteNode, workerPath, path, mode, token], {
    stdio: 'pipe',
  });
  await new Promise<void>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(
      () => reject(new Error(`Worker timed out: ${stdout} ${stderr}`)),
      15000,
    );
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes('\n')) {
        clearTimeout(timer);
        if (stdout.trim() === mode) resolve();
        else reject(new Error(`Unexpected worker output: ${stdout}`));
      }
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Worker exited ${code}/${signal}: ${stderr}`));
    });
  }).catch((error: unknown) => {
    child.kill('SIGKILL');
    throw error;
  });
  return child;
}

async function stopWorker(child: ChildProcessWithoutNullStreams) {
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  child.kill('SIGKILL');
  await exited;
}

describe('strict v2 local reconciliation barrier', () => {
  it('persists a refusal that blocks a later exact admission, including after reopen', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-reconciliation-barrier-'));
    const path = join(directory, 'history.db');
    const { db, approval } = ready(path);
    try {
      const result = closeStrictV2Reconciliation(db, approval);
      expect(result).toMatchObject({
        status: 'recorded',
        admissionAllowed: false,
        receipt: { approval, decision: 'rejected', code: 'admission_unavailable' },
      });
      expect(closeStrictV2Reconciliation(db, approval)).toEqual(result);
      expect(closeStrictV2Reconciliation(db, { ...approval, previewToken: 'changed' })).toEqual({
        status: 'conflict',
        admissionAllowed: false,
      });
      db.close();
      const reopened = new Database(path);
      try {
        prepareStrictV2Writer(reopened);
        expect(closeStrictV2Reconciliation(reopened, approval)).toEqual(result);
        expect(
          admitExperimentalStrictV2(reopened, approval, inputs, readStrictV2AdmissionBudget),
        ).toEqual({
          replayed: true,
          receipt: result.status === 'recorded' ? result.receipt : null,
        });
        expect(
          reopened
            .prepare("SELECT active_generation FROM strict_v2_roots WHERE root_id = 'root'")
            .get(),
        ).toEqual({ active_generation: 1 });
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reconciles a committed acceptance without changing it or authorizing execution', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-reconciliation-accepted-'));
    const { db, approval } = ready(join(directory, 'history.db'));
    try {
      const accepted = admitExperimentalStrictV2(
        db,
        approval,
        inputs,
        readStrictV2AdmissionBudget,
      ).receipt;
      expect(closeStrictV2Reconciliation(db, approval)).toEqual({
        status: 'recorded',
        admissionAllowed: false,
        receipt: accepted,
      });
      expect(closeStrictV2Reconciliation(db, { ...approval, approvedCapUsd: 3 })).toEqual({
        status: 'conflict',
        admissionAllowed: false,
      });
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM strict_v2_refusal_provenance').get(),
      ).toEqual({
        count: 0,
      });
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not upgrade unmarked evidence or write through broken provenance', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-reconciliation-unverified-'));
    const { db, approval } = ready(join(directory, 'history.db'));
    try {
      insertExperimentalReceipt(db, {
        approval,
        decision: 'accepted',
        code: 'accepted',
        generation: 1,
        decidedAt: 'now',
      });
      expect(closeStrictV2Reconciliation(db, approval)).toEqual({
        status: 'unverified',
        admissionAllowed: false,
      });
      expect(closeStrictV2Reconciliation(db, { ...approval, previewToken: 'changed' })).toEqual({
        status: 'unverified',
        admissionAllowed: false,
      });
      db.exec('DROP TRIGGER strict_v2_refusal_provenance_no_replace');
      expect(() => closeStrictV2Reconciliation(db, { ...approval, requestId: 'another' })).toThrow(
        /schema unavailable/,
      );
      expect(db.prepare('SELECT COUNT(*) AS count FROM strict_v2_resume_decisions').get()).toEqual({
        count: 1,
      });
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back the refusal when its provenance cannot be recorded', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-reconciliation-rollback-'));
    const { db, approval } = ready(join(directory, 'history.db'));
    try {
      db.exec(`CREATE TEMP TRIGGER fail_refusal AFTER INSERT ON main.strict_v2_refusal_provenance
        BEGIN SELECT RAISE(ABORT, 'refusal marker failed'); END`);
      expect(() => closeStrictV2Reconciliation(db, approval)).toThrow(/refusal marker failed/);
      expect(db.prepare('SELECT COUNT(*) AS count FROM strict_v2_resume_decisions').get()).toEqual({
        count: 0,
      });
      db.exec('DROP TRIGGER fail_refusal');
      expect(
        admitExperimentalStrictV2(db, approval, inputs, readStrictV2AdmissionBudget).receipt
          .decision,
      ).toBe('accepted');
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not mistake an in-flight transaction for absence, then refuses after rollback', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-reconciliation-inflight-'));
    const path = join(directory, 'history.db');
    const { db, approval } = ready(path);
    db.pragma('busy_timeout = 0');
    let worker: ChildProcessWithoutNullStreams | undefined;
    try {
      worker = await startWorker(path, 'decision', approval.previewToken);
      expect(() => closeStrictV2Reconciliation(db, approval)).toThrow(/locked|busy/i);
      await stopWorker(worker);
      worker = undefined;
      expect(closeStrictV2Reconciliation(db, approval)).toMatchObject({
        status: 'recorded',
        receipt: { decision: 'rejected', code: 'admission_unavailable' },
      });
      expect(
        admitExperimentalStrictV2(db, approval, inputs, readStrictV2AdmissionBudget).receipt
          .decision,
      ).toBe('rejected');
    } finally {
      if (worker) await stopWorker(worker);
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20000);

  it('finds a lost acceptance after its committing process dies', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-reconciliation-lost-'));
    const path = join(directory, 'history.db');
    const { db, approval } = ready(path);
    let worker: ChildProcessWithoutNullStreams | undefined;
    try {
      worker = await startWorker(path, 'committed', approval.previewToken);
      await stopWorker(worker);
      worker = undefined;
      expect(closeStrictV2Reconciliation(db, approval)).toMatchObject({
        status: 'recorded',
        admissionAllowed: false,
        receipt: { approval, decision: 'accepted', generation: 2 },
      });
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM strict_v2_refusal_provenance').get(),
      ).toEqual({
        count: 0,
      });
    } finally {
      if (worker) await stopWorker(worker);
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20000);
});
