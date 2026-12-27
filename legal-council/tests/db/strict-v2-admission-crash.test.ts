import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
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
} from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const workerPath = fileURLToPath(new URL('./strict-v2-admission-crash-worker.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function inputs() {
  return {
    compatibility,
    validate: validateStrictV2History,
    generations: {
      replay: replayStrictV2Generations,
      verify: verifyStrictV2GenerationHistory,
    },
    owner: { processIdentity: 'crash-owner', handshakeNonceId: 'crash-nonce' },
    operationId: 'crash-resume',
  };
}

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
    checkpoints: db.prepare('SELECT * FROM strict_v2_checkpoints ORDER BY root_id, child_id').all(),
    calls: db.prepare('SELECT * FROM strict_v2_call_receipts ORDER BY call_id, phase').all(),
    costs: db.prepare('SELECT * FROM cost_events ORDER BY id').all(),
    transcripts: db.prepare('SELECT * FROM transcripts ORDER BY id').all(),
  };
}

describe('experimental accepted admission process crashes', () => {
  let worker: ChildProcessWithoutNullStreams | undefined;
  let directory: string | undefined;
  let db: Database.Database | undefined;

  afterEach(async () => {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const exited = new Promise<void>((resolve) => worker!.once('close', () => resolve()));
      worker.kill('SIGKILL');
      await exited;
    }
    worker = undefined;
    if (db?.open) db.close();
    db = undefined;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  async function killAt(path: string, mode: string, token: string): Promise<number> {
    const child = spawn(process.execPath, [viteNodePath, workerPath, path, mode, token], {
      stdio: 'pipe',
    });
    worker = child;
    const pid = child.pid;
    if (!pid) throw new Error('Crash worker did not start');
    let stdout = '';
    let stderr = '';
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal }));
      },
    );
    const ready = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Worker timed out: ${stdout} ${stderr}`)),
        15000,
      );
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        const end = stdout.indexOf('\n');
        if (end >= 0) {
          clearTimeout(timer);
          resolve(stdout.slice(0, end));
        }
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('close', (code, signal) => {
        if (!stdout.includes('\n')) {
          clearTimeout(timer);
          reject(new Error(`Worker exited ${code}/${signal}: ${stderr}`));
        }
      });
    });
    void exited.catch(() => {});
    expect(await ready).toBe(mode);
    expect(child.kill('SIGKILL')).toBe(true);
    expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
    expect(stdout).toBe(`${mode}\n`);
    worker = undefined;
    return pid;
  }

  it.each([
    'reservation',
    'owner',
    'attempt',
    'generation',
    'revision',
    'journal',
    'operation',
    'decision',
    'committed',
  ])(
    'recovers consistently after process death at %s',
    async (mode) => {
      directory = mkdtempSync(join(tmpdir(), 'strict-v2-admission-crash-'));
      const path = join(directory, 'history.sqlite');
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
      const priorRevision = (before.roots[0] as { root_revision: number }).root_revision;
      db.close();
      db = undefined;

      const workerPid = await killAt(path, mode, approval.previewToken);
      db = new Database(path);
      prepareStrictV2Writer(db);
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);

      if (mode !== 'committed') {
        expect(snapshot(db)).toEqual(before);
        const accepted = admitExperimentalStrictV2(
          db,
          approval,
          inputs(),
          readStrictV2AdmissionBudget,
        );
        expect(accepted).toMatchObject({
          replayed: false,
          receipt: { approval, decision: 'accepted', code: 'accepted', generation: 2 },
        });
        const committed = snapshot(db);
        expect(
          admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget),
        ).toEqual({
          replayed: true,
          receipt: accepted.receipt,
        });
        expect(snapshot(db)).toEqual(committed);
      } else {
        const committed = snapshot(db);
        expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual(
          {
            status: 'running',
            cost_cap_usd: 2,
          },
        );
        expect(
          db
            .prepare(
              "SELECT active_generation, root_revision, full_cap FROM strict_v2_roots WHERE root_id = 'root'",
            )
            .get(),
        ).toEqual({ active_generation: 2, root_revision: priorRevision + 1, full_cap: 2 });
        expect(
          db
            .prepare(
              "SELECT generation, worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts WHERE root_id = 'root' ORDER BY generation",
            )
            .all(),
        ).toEqual([
          expect.objectContaining({ generation: 1, state: 'drained' }),
          {
            generation: 2,
            worker_pid: workerPid,
            process_identity: 'crash-owner',
            handshake_nonce_id: 'crash-nonce',
            state: 'active',
          },
        ]);
        expect(
          db
            .prepare(
              "SELECT j.generation, j.root_revision, j.operation_type, r.kind, r.generation AS receipt_generation FROM strict_v2_journal j JOIN strict_v2_operation_receipts r ON r.operation_id = j.operation_id WHERE j.operation_id = 'crash-resume'",
            )
            .all(),
        ).toEqual([
          {
            generation: 2,
            root_revision: priorRevision + 1,
            operation_type: 'resume',
            kind: 'resume',
            receipt_generation: 2,
          },
        ]);
        expect(committed.decisions).toHaveLength(1);
        expect(committed.journal).toHaveLength(before.journal.length + 1);
        expect(committed.operations).toHaveLength(before.operations.length + 1);
        expect(committed.checkpoints).toEqual(before.checkpoints);
        expect(committed.calls).toEqual(before.calls);
        expect(committed.costs).toEqual(before.costs);
        expect(committed.transcripts).toEqual(before.transcripts);
        const receiptBytes = db
          .prepare(
            "SELECT receipt_bytes FROM strict_v2_resume_decisions WHERE root_id = 'root' AND request_id = 'request'",
          )
          .pluck()
          .get();
        expect(Buffer.isBuffer(receiptBytes)).toBe(true);
        const persistedReceipt = JSON.parse((receiptBytes as Buffer).toString());
        expect(persistedReceipt).toMatchObject({
          approval,
          decision: 'accepted',
          code: 'accepted',
          generation: 2,
        });
        expect(
          admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget),
        ).toEqual({
          replayed: true,
          receipt: persistedReceipt,
        });
        expect(() =>
          admitExperimentalStrictV2(
            db!,
            { ...approval, approvedCapUsd: 1 },
            inputs(),
            readStrictV2AdmissionBudget,
          ),
        ).toThrow(/approval conflict/);
        expect(snapshot(db)).toEqual(committed);
        const observation = observeStrictV2DeadOwner(db, 'root');
        expect(observation).toMatchObject({
          rootId: 'root',
          generation: 2,
          workerPid,
          processIdentity: 'crash-owner',
          handshakeNonceId: 'crash-nonce',
          state: 'active',
          heartbeatAt: persistedReceipt.decidedAt,
        });
        expect(recoverStrictV2DeadOwner(db, observation!)).toBe(true);
        expect(
          db.prepare("SELECT status, owner_pid, cost_cap_usd FROM runs WHERE id = 'root'").get(),
        ).toEqual({ status: 'running', owner_pid: workerPid, cost_cap_usd: 2 });
        expect(
          db
            .prepare(
              "SELECT state FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
            )
            .pluck()
            .get(),
        ).toBe('orphaned');
      }
    },
    20000,
  );
});
