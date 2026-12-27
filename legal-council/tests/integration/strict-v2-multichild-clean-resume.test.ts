import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { settleStrictV2Root } from '../../src/db/strict-v2-root-settlement.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { previewResume } from '../../src/services/run-resume.js';
import {
  adaptVerifiedStrictV2GenerationHistory,
  createStrictV2WorkerStore,
} from '../../src/services/strict-v2-experimental.js';
import { runStrictV2WithLifecycleDrain } from '../../src/services/strict-v2-lifecycle-drain.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: '',
};

describe('experimental multi-child clean checkpoint resume', () => {
  it('keeps a completed child and continues a second child without repeating successful calls', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-multichild-resume-'));
    const path = join(directory, 'history.db');
    const fixture = strictV2InitialFixture(path);
    let db = fixture.db;
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', undefined);
    try {
      const { input } = fixture;
      const { snapshot } = input;
      snapshot.run.root.n_runs = 2;
      snapshot.run.children = [
        { ...snapshot.run.root, id: 'root-1' },
        { ...snapshot.run.root, id: 'root-2' },
      ];
      Object.assign(snapshot.run.provider, {
        provider: 'mock',
        baseUrl: '',
        model: 'mock',
        credentialScope: '',
      });
      snapshot.pricing.inputUsdPerMillion = 0;
      snapshot.pricing.outputUsdPerMillion = 0;
      snapshot.run.pricing = { ...snapshot.pricing };
      snapshot.run.procedure.phases[0].turns.push({
        actor: 'a',
        act: 'reply',
        when: 'true',
      });
      const machine = createMachineState(snapshot.run.procedure, snapshot.run.root.profile, []);
      machine.status = 'running';
      input.checkpoints = snapshot.run.children.map((child) => ({
        version: 1 as const,
        childId: child.id,
        revision: 1,
        machine: save(machine, 0),
        openTurn: null,
        terminal: null,
      }));
      db.exec(`
        DELETE FROM runs WHERE id = 'child';
        UPDATE runs SET n_runs = 2 WHERE id = 'root';
        INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd)
        VALUES ('root-1', 'case', 'root', 'running', 2),
               ('root-2', 'case', 'root', 'running', 2);
      `);
      setAppState(db, 'config.global_budget_usd', '2');
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));

      const firstOwner = {
        pid: process.pid,
        processIdentity: 'test-process',
        handshakeId: 'nonce',
      };
      const first = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: firstOwner.processIdentity,
          handshakeNonceId: firstOwner.handshakeId,
        },
        compatibility,
        firstOwner,
      );
      const commits: string[] = [];
      expect(
        await runStrictV2WithLifecycleDrain(db, {
          ...first,
          owner: firstOwner,
          lease: { rootId: 'root', epoch: 1 },
          trusted: {
            validate: () => {
              adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility);
              return true;
            },
          },
          onActorCommitted: ({ childId }) => commits.push(childId),
          interruptAfterCheckpoint: (checkpoint) =>
            checkpoint.childId === 'root-2' && checkpoint.machine.turnsTaken === 1,
        }),
      ).toEqual({ status: 'interrupted', reason: 'Interrupted at clean boundary' });
      expect(commits).toEqual(['root-1', 'root-1', 'root-2']);
      expect(() => first.store.load('root')).toThrow(/invalid or unsupported strict v2 history/i);
      const drained = adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility);
      expect(drained.admissionAllowed).toBe(false);
      expect(drained.state.attempts.at(-1)?.state).toBe('drained');
      expect([...drained.state.children.values()]).toMatchObject([
        { childId: 'root-1', openTurn: null, terminal: { status: 'completed' } },
        { childId: 'root-2', openTurn: null, terminal: null, machine: { turnsTaken: 1 } },
      ]);
      const successfulBefore = db
        .prepare(
          `SELECT generation, child_id, turn_ordinal, actor_index, call_id
           FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid`,
        )
        .all();
      expect(successfulBefore).toHaveLength(3);
      expect(db.prepare('SELECT id, run_id FROM run_outcomes ORDER BY id').all()).toEqual([
        { id: 'root-1', run_id: 'root' },
      ]);
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('drained');
      expect(() => first.writes.verifyLease(firstOwner, { rootId: 'root', epoch: 1 })).toThrow();
      expect(sumRunningCaps(db)).toBe(2);
      expect(() => settleStrictV2Root(db, 'root')).toThrow(/reservation retained/);

      db.close();
      db = new Database(path);
      prepareStrictV2Writer(db);
      const generations = {
        replay: replayStrictV2Generations,
        verify: verifyStrictV2GenerationHistory,
      };
      const preview = previewStrictV2(
        db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
        generations,
      );
      expect(preview).toMatchObject({ replayValid: true, admissionAllowed: false });
      expect(previewResume(db, 'root').eligible).toBe(false);
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'multichild-clean-resume',
        previewToken: preview.previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const secondOwner = {
        pid: process.pid,
        processIdentity: 'second-owner',
        handshakeId: 'second-nonce',
      };
      const admission = {
        compatibility,
        validate: validateStrictV2History,
        generations,
        owner: {
          processIdentity: secondOwner.processIdentity,
          handshakeNonceId: secondOwner.handshakeId,
        },
        operationId: 'resume-multichild',
      };
      const accepted = admitExperimentalStrictV2(
        db,
        approval,
        admission,
        readStrictV2AdmissionBudget,
      );
      expect(accepted).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2 },
      });
      expect(
        admitExperimentalStrictV2(db, approval, admission, readStrictV2AdmissionBudget),
      ).toEqual({
        replayed: true,
        receipt: accepted.receipt,
      });
      expect(sumRunningCaps(db)).toBe(2);
      const second = createStrictV2WorkerStore(
        {
          db,
          generation: 2,
          processIdentity: secondOwner.processIdentity,
          handshakeNonceId: secondOwner.handshakeId,
        },
        compatibility,
        secondOwner,
      );
      const stale = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: firstOwner.processIdentity,
          handshakeNonceId: firstOwner.handshakeId,
        },
        compatibility,
        firstOwner,
      );
      expect(() => stale.writes.verifyLease(firstOwner, { rootId: 'root', epoch: 1 })).toThrow();
      expect(
        (
          await runStrictV2WithLifecycleDrain(db, {
            ...second,
            owner: secondOwner,
            lease: { rootId: 'root', epoch: 2 },
            trusted: {
              validate: () => {
                adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility);
                return true;
              },
            },
            onActorCommitted: ({ childId }) => commits.push(childId),
          })
        ).status,
      ).toBe('completed');
      expect(commits).toEqual(['root-1', 'root-1', 'root-2', 'root-2']);
      const successfulAfter = db
        .prepare(
          `SELECT generation, child_id, turn_ordinal, actor_index, call_id
           FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid`,
        )
        .all();
      expect(successfulAfter.slice(0, 3)).toEqual(successfulBefore);
      expect(successfulAfter[3]).toMatchObject({
        generation: 2,
        child_id: 'root-2',
        turn_ordinal: 2,
        actor_index: 0,
      });
      expect(successfulAfter).toHaveLength(4);
      expect(
        db
          .prepare(
            `SELECT generation, child_id, turn_ordinal, actor_index, call_id
             FROM strict_v2_call_receipts WHERE phase = 'dispatch' ORDER BY rowid`,
          )
          .all(),
      ).toEqual(successfulAfter);
      expect(
        db.prepare('SELECT run_id, count(*) AS count FROM transcripts GROUP BY run_id').all(),
      ).toEqual([
        { run_id: 'root-1', count: 2 },
        { run_id: 'root-2', count: 2 },
      ]);
      expect(
        db.prepare('SELECT run_id, count(*) AS count FROM cost_events GROUP BY run_id').all(),
      ).toEqual([
        { run_id: 'root-1', count: 2 },
        { run_id: 'root-2', count: 2 },
      ]);
      expect(db.prepare('SELECT id, run_id FROM run_outcomes ORDER BY id').all()).toEqual([
        { id: 'root-1', run_id: 'root' },
        { id: 'root-2', run_id: 'root' },
      ]);
      expect(
        db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
      ).toEqual([
        { generation: 1, state: 'drained' },
        { generation: 2, state: 'drained' },
      ]);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(1);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect(sumRunningCaps(db)).toBe(2);
      expect(previewResume(db, 'root').eligible).toBe(false);
      expect(fetch).not.toHaveBeenCalled();
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      fetch.mockRestore();
      vi.unstubAllEnvs();
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
