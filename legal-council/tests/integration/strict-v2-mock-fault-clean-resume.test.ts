import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { settleStrictV2Root } from '../../src/db/strict-v2-root-settlement.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { bindStrictMockTransport } from '../../src/engine/strict-mock-transport.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { previewResume } from '../../src/services/run-resume.js';
import {
  adaptVerifiedStrictV2GenerationHistory,
  createStrictV2WorkerStore,
} from '../../src/services/strict-v2-experimental.js';
import type { AgentCallParams } from '../../src/engine/providers/types.js';
import type { StrictWorkerIdentity } from '../../src/types/strict-worker-contract.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: '',
};

const generations = {
  replay: replayStrictV2Generations,
  verify: verifyStrictV2GenerationHistory,
};

type Receipt = {
  generation: number;
  child_id: string;
  turn_ordinal: number;
  actor_index: number;
  call_id: string;
};

describe('experimental strict mock transport fault at a clean boundary', () => {
  it('drains and resumes twice without repeating successfully executed acts', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-mock-fault-resume-'));
    const path = join(directory, 'history.db');
    const fixture = strictV2InitialFixture(path);
    let db = fixture.db;
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', undefined);
    try {
      const { input } = fixture;
      const { snapshot } = input;
      Object.assign(snapshot.run.provider, {
        provider: 'mock',
        baseUrl: '',
        model: 'mock',
        credentialScope: '',
      });
      snapshot.pricing.inputUsdPerMillion = 0;
      snapshot.pricing.outputUsdPerMillion = 0;
      snapshot.run.pricing = { ...snapshot.pricing };
      snapshot.run.procedure.phases[0].turns.push(
        { actor: 'a', act: 'reply', when: 'true' },
        { actor: 'a', act: 'final', when: 'true' },
      );
      const machine = createMachineState(
        snapshot.run.procedure,
        snapshot.run.root.profile,
        snapshot.run.root.axes,
      );
      machine.status = 'running';
      input.checkpoints[0].machine = save(machine, 0);
      setAppState(db, 'config.global_budget_usd', '2');
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));

      const successfulCalls = () =>
        db
          .prepare(
            `SELECT generation, child_id, turn_ordinal, actor_index, call_id
             FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid`,
          )
          .all() as Receipt[];
      const dispatches = () =>
        db
          .prepare(
            `SELECT generation, child_id, turn_ordinal, actor_index, call_id
             FROM strict_v2_call_receipts WHERE phase = 'dispatch' ORDER BY rowid`,
          )
          .all() as Receipt[];
      const transcripts = () => db.prepare('SELECT * FROM transcripts ORDER BY rowid').all();
      const costs = () => db.prepare('SELECT * FROM cost_events ORDER BY rowid').all();
      const calls: Array<{ generation: number; act: string }> = [];
      const injectedFaults: Array<{ generation: number; act: string }> = [];
      const boundaryChecks: number[] = [];
      const capturedPrior: Array<{
        receipts: Receipt[];
        transcripts: unknown[];
        costs: unknown[];
      }> = [];

      for (let generation = 1; generation <= 3; generation++) {
        const owner: StrictWorkerIdentity =
          generation === 1
            ? { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' }
            : {
                pid: process.pid,
                processIdentity: `fault-owner-${generation}`,
                handshakeId: `fault-nonce-${generation}`,
              };
        if (generation > 1) {
          const preview = previewStrictV2(
            db,
            'root',
            compatibility,
            validateStrictV2History,
            readStrictV2AdmissionBudget,
            generations,
            validateStrictV2GenerationPolicy,
          );
          expect(preview).toMatchObject({
            replayValid: true,
            admissionAllowed: false,
            lifetimeCapUsd: 2,
          });
          const accepted = admitExperimentalStrictV2(
            db,
            {
              version: 2,
              rootId: 'root',
              requestId: `mock-fault-resume-${generation}`,
              previewToken: preview.previewToken,
              approvedCapUsd: 2,
              confirmCost: true,
              acknowledgeUncertainCharges: true,
            },
            {
              compatibility,
              validate: validateStrictV2History,
              generations,
              validateGenerations: validateStrictV2GenerationPolicy,
              owner: {
                processIdentity: owner.processIdentity,
                handshakeNonceId: owner.handshakeId,
              },
              operationId: `mock-fault-admission-${generation}`,
            },
            readStrictV2AdmissionBudget,
          );
          expect(accepted).toMatchObject({
            replayed: false,
            receipt: { decision: 'accepted', generation },
          });
          expect(sumRunningCaps(db)).toBe(2);
        }

        const worker = createStrictV2WorkerStore(
          {
            db,
            generation,
            processIdentity: owner.processIdentity,
            handshakeNonceId: owner.handshakeId,
          },
          compatibility,
          owner,
        );
        const lease = { rootId: 'root', epoch: generation };
        let faultPending = false;
        let bound = false;
        let inFlight = false;
        let successfulDrains = 0;
        const result = await runStrictWorker({
          ...worker,
          owner,
          lease,
          trusted: {
            validate: () => {
              adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility);
              return true;
            },
            bind: (frozen) => {
              expect(bound).toBe(false);
              bound = true;
              const transport = bindStrictMockTransport(frozen);
              return {
                async callOnce(params: AgentCallParams) {
                  const act = /^Atto: (.+)$/m.exec(params.prompt)?.[1] ?? '';
                  calls.push({ generation, act });
                  inFlight = true;
                  try {
                    const answer = await transport.callOnce(params);
                    if (generation < 3 && !faultPending) {
                      faultPending = true;
                      injectedFaults.push({ generation, act });
                    }
                    return answer;
                  } finally {
                    inFlight = false;
                  }
                },
                async drain() {
                  expect(inFlight).toBe(false);
                  await transport.drain();
                  successfulDrains++;
                },
              };
            },
          },
          interruptAfterCheckpoint: (checkpoint) => {
            if (!faultPending) return false;
            expect(inFlight).toBe(false);
            expect(successfulDrains).toBe(1);
            expect(checkpoint).toMatchObject({
              childId: 'child',
              openTurn: null,
              terminal: null,
              machine: { turnsTaken: generation },
            });
            expect(dispatches()).toEqual(successfulCalls());
            expect(successfulCalls()).toHaveLength(generation);
            boundaryChecks.push(generation);
            faultPending = false;
            return true;
          },
        });
        expect(bound).toBe(true);
        expect(inFlight).toBe(false);
        if (generation < 3) {
          expect(result).toEqual({
            status: 'interrupted',
            reason: 'Interrupted at clean boundary',
          });
        } else {
          expect(result.status).toBe('completed');
        }
        expect(successfulDrains).toBe(1);
        publishStrictV2Drain(db, {
          rootId: 'root',
          generation,
          workerPid: owner.pid,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
          transportDrained: true,
        });
        expect(() => worker.writes.verifyLease(owner, lease)).toThrow();
        expect(sumRunningCaps(db)).toBe(2);
        expect(previewResume(db, 'root').eligible).toBe(false);

        const persisted = adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility);
        expect(persisted.state.attempts.at(-1)?.state).toBe('drained');
        if (generation < 3) {
          expect([...persisted.state.children.values()]).toMatchObject([
            {
              childId: 'child',
              openTurn: null,
              terminal: null,
              machine: { turnsTaken: generation },
            },
          ]);
          expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(0);
          expect(() => settleStrictV2Root(db, 'root')).toThrow(/reservation retained/);
          capturedPrior.push({
            receipts: successfulCalls(),
            transcripts: transcripts(),
            costs: costs(),
          });
          db.close();
          db = new Database(path);
          prepareStrictV2Writer(db);
        }
      }

      expect(injectedFaults).toEqual([
        { generation: 1, act: 'plea' },
        { generation: 2, act: 'reply' },
      ]);
      expect(boundaryChecks).toEqual([1, 2]);
      expect(calls).toEqual([
        { generation: 1, act: 'plea' },
        { generation: 2, act: 'reply' },
        { generation: 3, act: 'final' },
      ]);
      const finalCalls = successfulCalls();
      expect(finalCalls).toEqual([
        expect.objectContaining({ generation: 1, child_id: 'child', turn_ordinal: 1 }),
        expect.objectContaining({ generation: 2, child_id: 'child', turn_ordinal: 2 }),
        expect.objectContaining({ generation: 3, child_id: 'child', turn_ordinal: 3 }),
      ]);
      expect(dispatches()).toEqual(finalCalls);
      expect(new Set(finalCalls.map(({ call_id }) => call_id)).size).toBe(3);
      for (const previous of capturedPrior) {
        expect(finalCalls.slice(0, previous.receipts.length)).toEqual(previous.receipts);
        expect(transcripts().slice(0, previous.transcripts.length)).toEqual(previous.transcripts);
        expect(costs().slice(0, previous.costs.length)).toEqual(previous.costs);
      }
      expect(transcripts()).toHaveLength(3);
      expect(costs()).toHaveLength(3);
      expect(db.prepare('SELECT id, run_id FROM run_outcomes').all()).toEqual([
        { id: 'child', run_id: 'root' },
      ]);
      expect(
        db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
      ).toEqual([
        { generation: 1, state: 'drained' },
        { generation: 2, state: 'drained' },
        { generation: 3, state: 'drained' },
      ]);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(2);
      expect(sumRunningCaps(db)).toBe(2);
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
