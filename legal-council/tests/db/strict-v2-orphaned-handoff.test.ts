import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { adaptVerifiedStrictV2GenerationHistory } from '../../src/db/strict-v2-adapter-generations.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const workerPath = fileURLToPath(new URL('./strict-v2-dead-owner-worker.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };
const options = {
  compatibility,
  validate: validateStrictV2History,
  generations,
  validateGenerations: validateStrictV2GenerationPolicy,
  owner: { processIdentity: 'new-owner', handshakeNonceId: 'new-nonce' },
  operationId: 'resume-orphan',
};

async function fixture(mode: string) {
  const directory = mkdtempSync(join(tmpdir(), 'strict-v2-orphan-handoff-'));
  const path = join(directory, 'history.db');
  const child = spawn(process.execPath, [viteNodePath, workerPath, path, mode]);
  let db: Database.Database | undefined;
  try {
    const [chunk] = await once(child.stdout, 'data');
    if (!String(chunk).includes('ready')) throw new Error('Worker did not initialize');
    db = new Database(path);
    prepareStrictV2Writer(db);
    const observed = observeStrictV2DeadOwner(db, 'root');
    if (!observed) throw new Error('Missing owner observation');
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
    if (!recoverStrictV2DeadOwner(db, observed)) throw new Error('Owner recovery failed');
    const connection = db;
    return {
      db: connection,
      cleanup() {
        connection.close();
        rmSync(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    db?.close();
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function preview(db: Database.Database) {
  return previewStrictV2(
    db,
    'root',
    compatibility,
    validateStrictV2History,
    readStrictV2AdmissionBudget,
    generations,
    validateStrictV2GenerationPolicy,
  );
}

function approval(token: string, requestId = 'request') {
  return {
    version: 2 as const,
    rootId: 'root',
    requestId,
    previewToken: token,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
}

function evidence(db: Database.Database) {
  return Object.fromEntries(
    [
      'runs',
      'strict_v2_roots',
      'strict_v2_attempts',
      'strict_v2_journal',
      'strict_v2_operation_receipts',
      'strict_v2_resume_decisions',
      'strict_v2_checkpoints',
      'strict_v2_call_receipts',
      'cost_events',
      'transcripts',
    ].map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]),
  );
}

describe('experimental orphaned retained-reservation handoff', () => {
  it.each([
    ['clean', 2],
    ['generation-2', 3],
  ])('hands off a clean %s history without adding a reservation', async (mode, generation) => {
    const context = await fixture(mode);
    const { db } = context;
    try {
      const before = evidence(db);
      const current = preview(db);
      expect(current).toMatchObject({
        eligible: false,
        admissionAllowed: false,
        replayValid: true,
        lifetimeCapUsd: 2,
      });
      const terms = approval(current.previewToken);
      const result = admitExperimentalStrictV2(db, terms, options, readStrictV2AdmissionBudget);
      expect(result).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation },
      });
      expect(sumRunningCaps(db)).toBe(2);
      expect(
        db.prepare("SELECT status, cost_cap_usd, owner_pid FROM runs WHERE id = 'root'").get(),
      ).toEqual({ status: 'running', cost_cap_usd: 2, owner_pid: process.pid });
      expect(
        db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
      ).toContainEqual({ generation, state: 'active' });
      expect(
        db
          .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision')
          .pluck()
          .all()
          .slice(-3),
      ).toEqual(['drain', 'error', 'resume']);
      const after = evidence(db);
      expect(after.strict_v2_checkpoints).toEqual(before.strict_v2_checkpoints);
      expect(after.strict_v2_call_receipts).toEqual(before.strict_v2_call_receipts);
      expect(after.cost_events).toEqual(before.cost_events);
      expect(after.transcripts).toEqual(before.transcripts);
      expect(
        adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility, generations).state,
      ).toMatchObject({ status: 'running' });
      expect(admitExperimentalStrictV2(db, terms, options, readStrictV2AdmissionBudget)).toEqual({
        replayed: true,
        receipt: result.receipt,
      });
      expect(evidence(db)).toEqual(after);
      expect(
        admitExperimentalStrictV2(
          db,
          approval(current.previewToken, 'other'),
          options,
          readStrictV2AdmissionBudget,
        ),
      ).toMatchObject({ receipt: { decision: 'rejected', code: 'stale_preview' } });
    } finally {
      context.cleanup();
    }
  });

  it.each(['dispatch', 'success', 'failure', 'generation-2-dispatch'])(
    'rejects an orphan with open or unsettled work: %s',
    async (mode) => {
      const context = await fixture(mode);
      const { db } = context;
      try {
        const before = evidence(db);
        const current = preview(db);
        expect(current).toMatchObject({ replayValid: false, admissionAllowed: false });
        expect(
          admitExperimentalStrictV2(
            db,
            approval(current.previewToken),
            options,
            readStrictV2AdmissionBudget,
          ),
        ).toMatchObject({
          receipt: { decision: 'rejected', code: 'invalid_eligibility', generation: null },
        });
        const after = evidence(db);
        expect({ ...after, strict_v2_resume_decisions: before.strict_v2_resume_decisions }).toEqual(
          before,
        );
        expect(sumRunningCaps(db)).toBe(2);
      } finally {
        context.cleanup();
      }
    },
  );

  it('requires the generation contract and policy even for a first-generation orphan', async () => {
    const context = await fixture('clean');
    try {
      const { db } = context;
      expect(
        previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ).replayValid,
      ).toBe(false);
      expect(
        previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
          generations,
        ).replayValid,
      ).toBe(false);
    } finally {
      context.cleanup();
    }
  });

  it('rejects a retained reservation above the current budget without changing evidence', async () => {
    const context = await fixture('clean');
    try {
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '1');
      const before = evidence(context.db);
      const current = preview(context.db);
      expect(
        admitExperimentalStrictV2(
          context.db,
          approval(current.previewToken),
          options,
          readStrictV2AdmissionBudget,
        ),
      ).toMatchObject({ receipt: { decision: 'rejected', code: 'budget_exceeded' } });
      const after = evidence(context.db);
      expect({ ...after, strict_v2_resume_decisions: before.strict_v2_resume_decisions }).toEqual(
        before,
      );
      expect(sumRunningCaps(context.db)).toBe(2);
    } finally {
      vi.unstubAllEnvs();
      context.cleanup();
    }
  });

  it('rolls back the interruption and owner handoff if acceptance cannot be recorded', async () => {
    const context = await fixture('clean');
    try {
      const { db } = context;
      const current = preview(db);
      db.exec(`CREATE TRIGGER orphan_handoff_abort BEFORE INSERT ON strict_v2_resume_decisions
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
      const before = evidence(db);
      expect(() =>
        admitExperimentalStrictV2(
          db,
          approval(current.previewToken),
          options,
          readStrictV2AdmissionBudget,
        ),
      ).toThrow('injected failure');
      expect(evidence(db)).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      context.cleanup();
    }
  });
});
