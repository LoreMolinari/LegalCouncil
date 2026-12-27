import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { reconcileStrictV2AcceptedEvidence } from '../../src/db/strict-v2-accepted-provenance.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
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
  new URL('../db/strict-v2-admission-crash-worker.ts', import.meta.url),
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

describe('experimental admission replay after owner recovery', () => {
  it('replays the committed decision without creating another generation after the owner dies', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-admission-orphan-replay-'));
    const path = join(directory, 'history.sqlite');
    let db: Database.Database | undefined;
    let child: ChildProcess | undefined;
    let childExit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
    try {
      const fixture = strictV2InitialFixture(path);
      db = fixture.db;
      publishAcceptedActorHistory(db, fixture.input);
      setAppState(db, 'config.global_budget_usd', '10');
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
      db.close();
      db = undefined;

      const worker = spawn(
        process.execPath,
        [viteNode, workerPath, path, 'committed', approval.previewToken],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      child = worker;
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          worker.once('error', reject);
          worker.once('close', (code, signal) => resolve({ code, signal }));
        },
      );
      childExit = exited;
      void exited.catch(() => {});
      await new Promise<void>((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(
          () => reject(new Error(`Admission worker timed out: ${stdout} ${stderr}`)),
          15000,
        );
        worker.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
          if (stdout.split('\n').includes('committed')) {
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
          if (!stdout.split('\n').includes('committed')) {
            clearTimeout(timer);
            reject(new Error(`Admission worker exited ${code}/${signal}: ${stderr}`));
          }
        });
      });

      db = new Database(path);
      prepareStrictV2Writer(db);
      const committed = reconcileStrictV2AcceptedEvidence(db, approval);
      expect(committed).toMatchObject({
        status: 'consistent_unverified',
        admissionAllowed: false,
        receipt: { approval, decision: 'accepted', generation: 2 },
      });
      if (committed.status !== 'consistent_unverified')
        throw new Error('Missing accepted evidence');
      const observation = observeStrictV2DeadOwner(db, 'root');
      expect(observation).toMatchObject({ generation: 2, workerPid: worker.pid });
      expect(recoverStrictV2DeadOwner(db, observation!)).toBe(false);

      expect(worker.kill('SIGKILL')).toBe(true);
      expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
      child = undefined;
      db.close();
      db = new Database(path);
      prepareStrictV2Writer(db);
      expect(recoverStrictV2DeadOwner(db, observation!)).toBe(true);
      expect(recoverStrictV2DeadOwner(db, observation!)).toBe(false);
      expect(sumRunningCaps(db)).toBe(2);

      const snapshot = () => ({
        roots: db!.prepare('SELECT * FROM strict_v2_roots').all(),
        attempts: db!.prepare('SELECT * FROM strict_v2_attempts ORDER BY generation').all(),
        decisions: db!.prepare('SELECT * FROM strict_v2_resume_decisions').all(),
        journal: db!.prepare('SELECT * FROM strict_v2_journal ORDER BY root_revision').all(),
        operations: db!
          .prepare('SELECT * FROM strict_v2_operation_receipts ORDER BY operation_id')
          .all(),
        calls: db!.prepare('SELECT * FROM strict_v2_call_receipts ORDER BY rowid').all(),
        transcripts: db!.prepare('SELECT * FROM transcripts ORDER BY rowid').all(),
        costs: db!.prepare('SELECT * FROM cost_events ORDER BY rowid').all(),
      });
      const recovered = snapshot();
      expect(recovered.attempts).toHaveLength(2);
      expect(recovered.attempts[1]).toMatchObject({ generation: 2, state: 'orphaned' });
      expect(recovered.decisions).toHaveLength(1);
      const input = {
        compatibility,
        validate: validateStrictV2History,
        generations,
        owner: { processIdentity: 'retry-owner', handshakeNonceId: 'retry-nonce' },
        operationId: 'retry-operation',
      };
      expect(admitExperimentalStrictV2(db, approval, input, readStrictV2AdmissionBudget)).toEqual({
        replayed: true,
        receipt: committed.receipt,
      });
      expect(() =>
        admitExperimentalStrictV2(
          db!,
          { ...approval, approvedCapUsd: 1 },
          input,
          readStrictV2AdmissionBudget,
        ),
      ).toThrow(/approval conflict/);
      expect(reconcileStrictV2AcceptedEvidence(db, approval)).toEqual(committed);
      expect(snapshot()).toEqual(recovered);
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      if (childExit) await childExit.catch(() => {});
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 25000);
});
