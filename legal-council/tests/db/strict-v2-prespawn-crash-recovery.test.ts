import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { abandonStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-abandon.js';
import { admitStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { bindStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-binding.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(new URL('./strict-v2-prespawn-crash-worker.ts', import.meta.url));
const inputs = {
  compatibility: {
    engineRevision: 'strict-worker-v1' as const,
    pricingVersion: 'token-v1' as const,
    credentialScope: 'account:1',
  },
  validate: validateStrictV2History,
  generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
  validateGenerations: validateStrictV2GenerationPolicy,
};

function snapshot(db: Database.Database) {
  return Object.fromEntries(
    [
      'runs',
      'strict_v2_roots',
      'strict_v2_attempts',
      'strict_v2_spawn_capabilities',
      'strict_v2_spawn_capability_bindings',
      'strict_v2_journal',
      'strict_v2_operation_receipts',
      'strict_v2_resume_decisions',
      'strict_v2_accepted_provenance',
      'strict_v2_refusal_provenance',
    ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
  );
}

async function killAt(path: string, mode: string, token: string): Promise<number> {
  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    [viteNode, workerPath, path, mode, token],
    { stdio: 'pipe' },
  );
  let stderr = '';
  let stdout = '';
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Worker timed out: ${stderr}`)), 15000);
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.includes('\n')) {
          clearTimeout(timer);
          resolve();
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
    expect(stdout).toBe(`${mode}\n`);
    if (!child.pid) throw new Error('Worker PID unavailable');
    const pid = child.pid;
    expect(child.kill('SIGKILL')).toBe(true);
    expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
    return pid;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  }
}

describe('pre-spawn crash recovery', () => {
  it.each([
    'bind-attempt',
    'bind-owner',
    'bind-evidence',
    'bind-revision',
    'bind-journal',
    'bind-receipt',
    'bind-committed',
  ])(
    'retains reservation and fences a worker killed at %s',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-bind-crash-'));
      const path = join(directory, 'history.sqlite');
      let db: Database.Database | undefined;
      try {
        const fixture = strictV2InitialFixture(path);
        db = fixture.db;
        publishAcceptedActorHistory(db, fixture.input);
        const preview = previewStrictV2(
          db,
          'root',
          inputs.compatibility,
          inputs.validate,
          readStrictV2AdmissionBudget,
          inputs.generations,
          inputs.validateGenerations,
        );
        const approval = {
          version: 2 as const,
          rootId: 'root',
          requestId: 'bind-crash-request',
          previewToken: preview.previewToken,
          approvedCapUsd: 2,
          confirmCost: true as const,
          acknowledgeUncertainCharges: true as const,
        };
        const admission = admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
        if (admission.replayed || !admission.capability) throw new Error('Missing capability');
        const before = snapshot(db);
        db.close();
        db = undefined;
        const workerPid = await killAt(path, mode, admission.capability);
        db = new Database(path);
        prepareStrictV2Writer(db);
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
        expect(sumRunningCaps(db)).toBe(2);
        expect(admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget)).toEqual({
          replayed: true,
          receipt: admission.receipt,
        });

        if (mode !== 'bind-committed') {
          expect(snapshot(db)).toEqual(before);
          const claim = claimStrictV2Execution(db, 'root');
          try {
            bindStrictV2Prespawn(
              db,
              {
                rootId: 'root',
                generation: 2,
                capability: admission.capability,
                processIdentity: 'replacement-child',
              },
              claim,
            );
          } finally {
            claim.release();
          }
          expect(
            db
              .prepare(
                'SELECT worker_pid, process_identity FROM strict_v2_attempts WHERE generation = 2',
              )
              .get(),
          ).toEqual({ worker_pid: process.pid, process_identity: 'replacement-child' });
        } else {
          expect(
            db
              .prepare('SELECT state, worker_pid FROM strict_v2_attempts WHERE generation = 2')
              .get(),
          ).toEqual({ state: 'active', worker_pid: workerPid });
          expect(() => abandonStrictV2Prespawn(db!, 'root', 2)).toThrow(/unbound/);
          const claim = claimStrictV2Execution(db, 'root');
          try {
            expect(() =>
              bindStrictV2Prespawn(
                db!,
                {
                  rootId: 'root',
                  generation: 2,
                  capability: admission.capability!,
                  processIdentity: 'replacement-child',
                },
                claim,
              ),
            ).toThrow(/unbound/);
          } finally {
            claim.release();
          }
          const observation = observeStrictV2DeadOwner(db, 'root');
          expect(observation).toMatchObject({ generation: 2, workerPid });
          expect(recoverStrictV2DeadOwner(db, observation!)).toBe(true);
          expect(
            db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
          ).toBe('orphaned');
          expect(sumRunningCaps(db)).toBe(2);
        }
      } finally {
        if (db?.open) db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );

  it.each([
    'reservation',
    'attempt',
    'root',
    'capability',
    'journal',
    'operation',
    'revision',
    'decision',
    'provenance',
    'committed',
    'abandon',
  ])(
    'retains atomic evidence after process death at %s',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-crash-'));
      const path = join(directory, 'history.sqlite');
      let db: Database.Database | undefined;
      try {
        const fixture = strictV2InitialFixture(path);
        db = fixture.db;
        publishAcceptedActorHistory(db, fixture.input);
        const preview = previewStrictV2(
          db,
          'root',
          inputs.compatibility,
          inputs.validate,
          readStrictV2AdmissionBudget,
          inputs.generations,
          inputs.validateGenerations,
        );
        expect(preview.replayValid).toBe(true);
        const approval = {
          version: 2 as const,
          rootId: 'root',
          requestId: 'request',
          previewToken: preview.previewToken,
          approvedCapUsd: 2,
          confirmCost: true as const,
          acknowledgeUncertainCharges: true as const,
        };
        const admission =
          mode === 'abandon'
            ? admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget)
            : null;
        const before = snapshot(db);
        db.close();
        db = undefined;
        await killAt(path, mode, approval.previewToken);
        db = new Database(path);
        prepareStrictV2Writer(db);
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);

        if (mode !== 'committed') {
          expect(snapshot(db)).toEqual(before);
          if (mode === 'abandon') {
            if (!admission || admission.replayed || !admission.capability)
              throw new Error('Missing capability');
            abandonStrictV2Prespawn(db, 'root', 2);
            const claim = claimStrictV2Execution(db, 'root');
            try {
              expect(() =>
                bindStrictV2Prespawn(
                  db!,
                  {
                    rootId: 'root',
                    generation: 2,
                    capability: admission.capability!,
                    processIdentity: 'late-child',
                  },
                  claim,
                ),
              ).toThrow(/unbound/);
            } finally {
              claim.release();
            }
            expect(sumRunningCaps(db)).toBe(2);
          } else {
            const retry = admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
            expect(retry).toMatchObject({ replayed: false, receipt: { decision: 'accepted' } });
            expect(retry).toHaveProperty('capability');
          }
        } else {
          const committed = snapshot(db);
          expect(sumRunningCaps(db)).toBe(2);
          expect(
            db
              .prepare('SELECT state, worker_pid FROM strict_v2_attempts WHERE generation = 2')
              .get(),
          ).toEqual({ state: 'unbound', worker_pid: null });
          const replay = admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
          expect(replay).toMatchObject({ replayed: true, receipt: { decision: 'accepted' } });
          expect(replay).not.toHaveProperty('capability');
          expect(() =>
            admitStrictV2Prespawn(
              db!,
              { ...approval, approvedCapUsd: 1 },
              inputs,
              readStrictV2AdmissionBudget,
            ),
          ).toThrow(/conflict/);
          expect(snapshot(db)).toEqual(committed);
          abandonStrictV2Prespawn(db, 'root', 2);
          expect(sumRunningCaps(db)).toBe(2);
          expect(
            db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
          ).toBe('abandoned');
        }
      } finally {
        if (db?.open) db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
