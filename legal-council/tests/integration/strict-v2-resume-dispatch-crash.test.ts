import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { inspectStrictV2AtomicAcceptedReceipt } from '../../src/db/strict-v2-accepted-receipt.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { previewResume, refuseResume } from '../../src/services/run-resume.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(
  new URL('./strict-v2-resume-dispatch-crash-worker.ts', import.meta.url),
);
const compatibility = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };

describe('resumed strict v2 worker dispatch crash', () => {
  it.each(['inside', 'after'] as const)(
    'fences generation two when killed %s its dispatch commit',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-resume-dispatch-crash-'));
      const path = join(directory, 'history.sqlite');
      let db: Database.Database | undefined;
      let child: ChildProcessWithoutNullStreams | undefined;
      let exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
      try {
        const fixture = strictV2InitialFixture(path);
        db = fixture.db;
        fixture.input.snapshot.run.procedure.phases[0].turns.push({
          actor: 'a',
          act: 'reply',
          when: 'true',
        });
        const machine = createMachineState(
          fixture.input.snapshot.run.procedure,
          fixture.input.snapshot.run.root.profile,
          [],
        );
        machine.status = 'running';
        fixture.input.checkpoints[0].machine = save(machine, 0);
        publishAcceptedActorHistory(db, fixture.input);
        const approval = {
          version: 2 as const,
          rootId: 'root',
          requestId: 'resume-request',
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
        db.close();
        db = undefined;
        child = spawn(process.execPath, [viteNode, workerPath, path, mode], { stdio: 'pipe' });
        const worker = child;
        exited = new Promise((resolve, reject) => {
          worker.once('error', reject);
          worker.once('close', (code, signal) => resolve({ code, signal }));
        });
        void exited.catch(() => {});
        await new Promise<void>((resolve, reject) => {
          let stdout = '';
          let stderr = '';
          const timer = setTimeout(
            () => reject(new Error(`Worker timed out: ${stdout} ${stderr}`)),
            15000,
          );
          worker.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString();
            if (stdout.split('\n').includes(mode)) {
              clearTimeout(timer);
              resolve();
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
            if (!stdout.split('\n').includes(mode)) {
              clearTimeout(timer);
              reject(new Error(`Worker exited ${code}/${signal}: ${stdout} ${stderr}`));
            }
          });
        });
        expect(worker.kill('SIGKILL')).toBe(true);
        expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
        db = new Database(path, { fileMustExist: true });
        prepareStrictV2Writer(db);
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
        expect(
          db.prepare('SELECT generation, phase FROM strict_v2_call_receipts ORDER BY rowid').all(),
        ).toEqual([
          { generation: 1, phase: 'dispatch' },
          { generation: 1, phase: 'success' },
          ...(mode === 'after' ? [{ generation: 2, phase: 'dispatch' }] : []),
        ]);
        expect(db.prepare('SELECT content FROM transcripts ORDER BY rowid').pluck().all()).toEqual([
          'answer',
        ]);
        expect(db.prepare('SELECT COUNT(*) FROM cost_events').pluck().get()).toBe(1);
        expect(sumRunningCaps(db)).toBe(2);
        const receipt = inspectStrictV2AtomicAcceptedReceipt(db, approval);
        expect(receipt).toMatchObject({
          status: 'atomic_local_receipt',
          admissionAllowed: false,
          receipt: { decision: 'accepted', generation: 2 },
        });
        if (receipt.status !== 'atomic_local_receipt') throw new Error('Missing accepted receipt');
        const observed = observeStrictV2DeadOwner(db, 'root');
        expect(observed).toMatchObject({ generation: 2, workerPid: worker.pid });
        expect(recoverStrictV2DeadOwner(db, observed!)).toBe(true);
        expect(recoverStrictV2DeadOwner(db, observed!)).toBe(false);
        expect(
          db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
        ).toEqual([
          { generation: 1, state: 'drained' },
          { generation: 2, state: 'orphaned' },
        ]);
        expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toEqual(
          mode === 'after'
            ? [
                {
                  childId: 'child',
                  turnOrdinal: 2,
                  actorIndex: 0,
                  callId: expect.any(String),
                  source: 'dispatch',
                },
              ]
            : [],
        );
        expect(inspectStrictV2AtomicAcceptedReceipt(db, approval)).toEqual(receipt);
        expect(
          admitExperimentalStrictV2(
            db,
            approval,
            {
              compatibility,
              validate: validateStrictV2History,
              generations,
              owner: { processIdentity: 'retry-owner', handshakeNonceId: 'retry-nonce' },
              operationId: 'retry-operation',
            },
            readStrictV2AdmissionBudget,
          ),
        ).toEqual({ replayed: true, receipt: receipt.receipt });
        expect(db.prepare('SELECT COUNT(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
        expect(sumRunningCaps(db)).toBe(2);
        expect(previewResume(db, 'root').eligible).toBe(false);
        expect(() => refuseResume()).toThrow(/resume is unavailable/i);
        if (mode === 'after') {
          const preview = previewStrictV2(
            db,
            'root',
            compatibility,
            validateStrictV2History,
            readStrictV2AdmissionBudget,
            generations,
          );
          expect(preview).toMatchObject({
            eligible: false,
            admissionAllowed: false,
            replayValid: false,
          });
          expect(
            admitExperimentalStrictV2(
              db,
              {
                ...approval,
                requestId: 'new-request',
                previewToken: preview.previewToken,
              },
              {
                compatibility,
                validate: validateStrictV2History,
                generations,
                owner: { processIdentity: 'new-owner', handshakeNonceId: 'new-nonce' },
                operationId: 'new-operation',
              },
              readStrictV2AdmissionBudget,
            ).receipt,
          ).toMatchObject({ decision: 'rejected', code: 'invalid_eligibility', generation: null });
          expect(db.prepare('SELECT COUNT(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
          expect(sumRunningCaps(db)).toBe(2);
        }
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
