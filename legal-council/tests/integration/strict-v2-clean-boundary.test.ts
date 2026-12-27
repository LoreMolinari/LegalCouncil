import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { settleStrictV2Root } from '../../src/db/strict-v2-root-settlement.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save } from '../../src/engine/strict-worker-state.js';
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

describe('experimental clean checkpoint boundary', () => {
  it('resumes a drained real worker without releasing its cap or replaying successful calls', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-clean-boundary-'));
    const path = join(directory, 'history.db');
    const fixture = strictV2InitialFixture(path);
    let db = fixture.db;
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    try {
      const { input } = fixture;
      Object.assign(input.snapshot.run.provider, {
        provider: 'mock',
        baseUrl: '',
        model: 'mock',
        credentialScope: '',
      });
      input.snapshot.pricing.inputUsdPerMillion = 0;
      input.snapshot.pricing.outputUsdPerMillion = 0;
      input.snapshot.run.pricing = { ...input.snapshot.pricing };
      input.snapshot.run.procedure.phases[0].turns.push({
        actor: 'a',
        act: 'reply',
        when: 'true',
      });
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      input.checkpoints[0].machine = save(machine, 0);
      db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
      const first = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
        },
        compatibility,
        owner,
      );
      expect(
        await runStrictV2WithLifecycleDrain(db, {
          ...first,
          owner,
          lease: { rootId: 'root', epoch: 1 },
          trusted: {
            validate: () => {
              adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility);
              return true;
            },
          },
          interruptAfterCheckpoint: (checkpoint) => checkpoint.machine.turnsTaken === 1,
        }),
      ).toEqual({ status: 'interrupted', reason: 'Interrupted at clean boundary' });
      const interrupted = adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility);
      expect([...interrupted.state.children.values()]).toMatchObject([
        { childId: 'child', openTurn: null, terminal: null, machine: { turnsTaken: 1 } },
      ]);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(0);
      expect(() => first.writes.verifyLease(owner, { rootId: 'root', epoch: 1 })).toThrow();
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('drained');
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
      expect(preview.admissionAllowed).toBe(false);
      expect(preview.replayValid).toBe(true);
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'clean-boundary',
        previewToken: preview.previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const admissionInput = {
        compatibility,
        validate: validateStrictV2History,
        generations,
        owner: { processIdentity: 'second-owner', handshakeNonceId: 'second-nonce' },
        operationId: 'resume-clean-boundary',
      };
      const accepted = admitExperimentalStrictV2(
        db,
        approval,
        admissionInput,
        readStrictV2AdmissionBudget,
      );
      expect(accepted).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2 },
      });
      expect(
        admitExperimentalStrictV2(db, approval, admissionInput, readStrictV2AdmissionBudget),
      ).toEqual({
        replayed: true,
        receipt: accepted.receipt,
      });
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(1);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect(sumRunningCaps(db)).toBe(2);
      const secondOwner = {
        pid: process.pid,
        processIdentity: admissionInput.owner.processIdentity,
        handshakeId: admissionInput.owner.handshakeNonceId,
      };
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
          })
        ).status,
      ).toBe('completed');
      expect(
        db.prepare('SELECT generation, phase FROM strict_v2_call_receipts ORDER BY rowid').all(),
      ).toEqual([
        { generation: 1, phase: 'dispatch' },
        { generation: 1, phase: 'success' },
        { generation: 2, phase: 'dispatch' },
        { generation: 2, phase: 'success' },
      ]);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(2);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(2);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(sumRunningCaps(db)).toBe(2);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
