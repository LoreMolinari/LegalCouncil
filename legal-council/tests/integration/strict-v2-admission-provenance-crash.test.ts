import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import {
  inspectStrictV2AtomicAcceptedReceipt,
  reconcileStrictV2AtomicDecision,
} from '../../src/db/strict-v2-accepted-receipt.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(
  new URL('./strict-v2-admission-provenance-crash-worker.ts', import.meta.url),
);
const compatibility = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;
const generations = {
  replay: replayStrictV2Generations,
  verify: verifyStrictV2GenerationHistory,
};

function snapshot(db: Database.Database) {
  return {
    runs: db.prepare('SELECT * FROM runs ORDER BY id').all(),
    roots: db.prepare('SELECT * FROM strict_v2_roots ORDER BY root_id').all(),
    attempts: db.prepare('SELECT * FROM strict_v2_attempts ORDER BY root_id, generation').all(),
    journal: db.prepare('SELECT * FROM strict_v2_journal ORDER BY root_id, root_revision').all(),
    operations: db
      .prepare('SELECT * FROM strict_v2_operation_receipts ORDER BY operation_id')
      .all(),
    decisions: db
      .prepare('SELECT * FROM strict_v2_resume_decisions ORDER BY root_id, request_id')
      .all(),
    provenance: db
      .prepare('SELECT * FROM strict_v2_accepted_provenance ORDER BY root_id, request_id')
      .all(),
    refusals: db
      .prepare('SELECT * FROM strict_v2_refusal_provenance ORDER BY root_id, request_id')
      .all(),
  };
}

describe('experimental accepted provenance crash boundary', () => {
  it.each(['provenance', 'committed'])(
    'preserves atomic reconciliation when the writer dies at %s',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-accepted-provenance-crash-'));
      const path = join(directory, 'history.sqlite');
      let db: Database.Database | undefined;
      let child: ChildProcessWithoutNullStreams | undefined;
      let exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
      try {
        const fixture = strictV2InitialFixture(path);
        db = fixture.db;
        publishAcceptedActorHistory(db, fixture.input);
        const approval = {
          version: 2 as const,
          rootId: 'root',
          requestId: 'request',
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

        child = spawn(process.execPath, [viteNode, workerPath, path, mode, approval.previewToken], {
          stdio: 'pipe',
        });
        const worker = child;
        const workerPid = worker.pid;
        expect(workerPid).toBeDefined();
        let stdout = '';
        let stderr = '';
        exited = new Promise((resolve, reject) => {
          worker.once('error', reject);
          worker.once('close', (code, signal) => resolve({ code, signal }));
        });
        const ready = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Worker timed out: ${stdout} ${stderr}`)),
            15000,
          );
          worker.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString();
            if (stdout.includes('\n')) {
              clearTimeout(timer);
              if (stdout === `${mode}\n`) resolve();
              else reject(new Error(`Unexpected worker output: ${stdout}`));
            }
          });
          worker.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          worker.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
          worker.once('close', (code, signal) => {
            if (!stdout.includes('\n')) {
              clearTimeout(timer);
              reject(new Error(`Worker exited ${code}/${signal}: ${stderr}`));
            }
          });
        });
        await ready;

        if (mode === 'provenance') {
          expect(snapshot(db)).toEqual(before);
          expect(inspectStrictV2AtomicAcceptedReceipt(db, approval)).toEqual({
            status: 'pending_or_unknown',
            admissionAllowed: false,
          });
          expect(sumRunningCaps(db)).toBe(0);
        } else {
          expect(inspectStrictV2AtomicAcceptedReceipt(db, approval)).toMatchObject({
            status: 'atomic_local_receipt',
            admissionAllowed: false,
          });
          expect(sumRunningCaps(db)).toBe(2);
        }

        expect(worker.kill('SIGKILL')).toBe(true);
        expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
        db.close();
        db = new Database(path, { fileMustExist: true });
        prepareStrictV2Writer(db);
        expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);

        const inputs = {
          compatibility,
          validate: validateStrictV2History,
          generations,
          owner: { processIdentity: 'retry-owner', handshakeNonceId: 'retry-nonce' },
          operationId: 'retry-resume',
        };
        if (mode === 'provenance') {
          expect(snapshot(db)).toEqual(before);
          expect(inspectStrictV2AtomicAcceptedReceipt(db, approval)).toEqual({
            status: 'pending_or_unknown',
            admissionAllowed: false,
          });
          const accepted = admitExperimentalStrictV2(
            db,
            approval,
            inputs,
            readStrictV2AdmissionBudget,
          );
          expect(accepted).toMatchObject({
            replayed: false,
            receipt: { decision: 'accepted', generation: 2 },
          });
          expect(inspectStrictV2AtomicAcceptedReceipt(db, approval)).toEqual({
            status: 'atomic_local_receipt',
            admissionAllowed: false,
            receipt: accepted.receipt,
          });
        } else {
          const committed = snapshot(db);
          const receipt = inspectStrictV2AtomicAcceptedReceipt(db, approval);
          expect(receipt).toMatchObject({
            status: 'atomic_local_receipt',
            admissionAllowed: false,
            receipt: { approval, decision: 'accepted', generation: 2 },
          });
          if (receipt.status !== 'atomic_local_receipt')
            throw new Error('Missing committed receipt');
          expect(
            admitExperimentalStrictV2(db, approval, inputs, readStrictV2AdmissionBudget),
          ).toEqual({
            replayed: true,
            receipt: receipt.receipt,
          });
          expect(reconcileStrictV2AtomicDecision(db, { ...approval, approvedCapUsd: 1 })).toEqual({
            status: 'conflict',
            admissionAllowed: false,
          });
          expect(snapshot(db)).toEqual(committed);
          expect(
            db
              .prepare('SELECT worker_pid FROM strict_v2_attempts WHERE generation = 2')
              .pluck()
              .get(),
          ).toBe(workerPid);
        }
        expect(sumRunningCaps(db)).toBe(2);
        expect(db.prepare('SELECT COUNT(*) FROM strict_v2_accepted_provenance').pluck().get()).toBe(
          1,
        );
        expect(db.prepare('SELECT COUNT(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(1);
        expect(db.prepare('SELECT COUNT(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        if (exited) await exited.catch(() => {});
        if (db?.open) db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
