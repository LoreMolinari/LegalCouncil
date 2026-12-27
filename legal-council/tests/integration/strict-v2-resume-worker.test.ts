import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

describe('experimental resumed worker with SQLite', () => {
  it('continues accepted generation two without replaying generation one calls', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-resumed-worker-'));
    const path = join(directory, 'history.db');
    const fixture = strictV2InitialFixture(path);
    let db = fixture.db;
    try {
      const { input } = fixture;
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
      publishAcceptedActorHistory(db, input);
      const preview = previewStrictV2(
        db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
      );
      const owner = {
        pid: process.pid,
        processIdentity: 'resume-owner',
        handshakeId: 'resume-nonce',
      };
      expect(
        admitExperimentalStrictV2(
          db,
          {
            version: 2,
            rootId: 'root',
            requestId: 'resume-request',
            previewToken: preview.previewToken,
            approvedCapUsd: 2,
            confirmCost: true,
            acknowledgeUncertainCharges: true,
          },
          {
            compatibility,
            validate: validateStrictV2History,
            generations: {
              replay: replayStrictV2Generations,
              verify: verifyStrictV2GenerationHistory,
            },
            owner: {
              processIdentity: owner.processIdentity,
              handshakeNonceId: owner.handshakeId,
            },
            operationId: 'resume-operation',
          },
          readStrictV2AdmissionBudget,
        ).receipt,
      ).toMatchObject({ decision: 'accepted', generation: 2 });
      db.close();
      db = new Database(path);
      prepareStrictV2Writer(db);
      const priorOwner = {
        pid: process.pid,
        processIdentity: 'test-process',
        handshakeId: 'nonce',
      };
      const priorWrites = strictV2WorkerWrites({
        db,
        generation: 1,
        processIdentity: priorOwner.processIdentity,
        handshakeNonceId: priorOwner.handshakeId,
      });
      expect(() => priorWrites.verifyLease(priorOwner, { rootId: 'root', epoch: 1 })).toThrow(
        /inactive generation/,
      );
      const { store, writes } = createStrictV2WorkerStore(
        {
          db,
          generation: 2,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
        },
        compatibility,
        owner,
      );
      expect(store.load('root')).not.toBeNull();
      let calls = 0;
      const result = await runStrictWorker({
        owner,
        lease: { rootId: 'root', epoch: 2 },
        store,
        writes,
        trusted: {
          validate: () => true,
          bind: () => ({
            callOnce: async () => {
              calls++;
              return {
                content: 'continued answer',
                isAiGenerated: true,
                tokens: { input: 1, output: 0, total: 1, source: 'provider' },
                costUsd: 0.000001,
                costComplete: true,
              };
            },
            drain: async () => {},
          }),
        },
      });
      expect(result.status).toBe('completed');
      expect(calls).toBe(1);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(2);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(2);
      expect(store.load('root')?.recordedSpendUsd).toBeCloseTo(0.000002);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
