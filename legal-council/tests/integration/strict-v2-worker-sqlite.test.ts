import { describe, expect, it } from 'vitest';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { createStrictV2WorkerReadStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

describe('experimental strict worker with SQLite', () => {
  it.each(['signal', 'checkpoint'] as const)(
    'publishes the final outcome despite %s interruption',
    async (interruption) => {
      const { db, input } = strictV2InitialFixture();
      try {
        strictV2Write(db, () => createStrictV2InitialHistory(db, input));
        const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
        const { store, writes } = createStrictV2WorkerStore(
          {
            db,
            generation: 1,
            processIdentity: owner.processIdentity,
            handshakeNonceId: owner.handshakeId,
          },
          {
            engineRevision: 'strict-worker-v1',
            pricingVersion: 'token-v1',
            credentialScope: 'account:1',
          },
          owner,
        );
        const controller = new AbortController();
        let calls = 0;
        const result = await runStrictWorker({
          owner,
          lease: { rootId: 'root', epoch: 1 },
          store,
          writes,
          signal: controller.signal,
          interruptAfterCheckpoint: () => interruption === 'checkpoint',
          onActorCommitted: () => {
            if (interruption === 'signal') controller.abort();
          },
          trusted: {
            validate: () => true,
            bind: () => ({
              callOnce: async () => {
                calls++;
                return {
                  content: 'answer',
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
        expect(store.load('root')).toMatchObject({
          children: [{ openTurn: null, terminal: { status: 'completed' } }],
          recordedSpendUsd: 0.000001,
        });
        expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(1);
        expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(1);
        expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
        expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
          'running',
        );
      } finally {
        db.close();
      }
    },
  );

  it('leaves the child nonterminal if cancellation coincides with a store read failure', async () => {
    const { db, input } = strictV2InitialFixture();
    try {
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
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
      const { store, writes } = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
        },
        {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope: 'account:1',
        },
        owner,
      );
      const controller = new AbortController();
      let calls = 0;
      const result = await runStrictWorker({
        owner,
        lease: { rootId: 'root', epoch: 1 },
        store: {
          ...store,
          load: (rootId) => {
            if (controller.signal.aborted) throw new Error('read unavailable');
            return store.load(rootId);
          },
        },
        writes,
        signal: controller.signal,
        trusted: {
          validate: () => true,
          bind: () => ({
            callOnce: async () => {
              calls++;
              return {
                content: 'answer',
                isAiGenerated: true,
                tokens: { input: 1, output: 0, total: 1, source: 'provider' },
                costUsd: 0.000001,
                costComplete: true,
              };
            },
            drain: async () => {},
          }),
        },
        onActorCommitted: () => controller.abort(),
      });
      expect(result.status).toBe('uncertain');
      expect(calls).toBe(1);
      expect(store.load('root')).toMatchObject({
        children: [{ terminal: null, openTurn: null, machine: { turnsTaken: 1 } }],
        recordedSpendUsd: 0.000001,
      });
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(0);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect(
        db.prepare("SELECT full_cap FROM strict_v2_roots WHERE root_id = 'root'").pluck().get(),
      ).toBe(2);
      expect(
        (
          await runStrictWorker({
            owner,
            lease: { rootId: 'root', epoch: 1 },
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
          })
        ).status,
      ).toBe('completed');
      expect(calls).toBe(2);
      expect(
        db.prepare('SELECT content FROM transcripts ORDER BY sequence_number').pluck().all(),
      ).toEqual(['answer', 'continued answer']);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(2);
      expect(store.load('root')?.recordedSpendUsd).toBeCloseTo(0.000002);
    } finally {
      db.close();
    }
  });

  it('continues a clean checkpoint without republishing the completed call', async () => {
    const { db, input } = strictV2InitialFixture();
    try {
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
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
      const lease = { rootId: 'root', epoch: 1 };
      const store = createStrictV2WorkerReadStore(db, {
        engineRevision: 'strict-worker-v1',
        pricingVersion: 'token-v1',
        credentialScope: 'account:1',
      });
      const writes = strictV2WorkerWrites({
        db,
        generation: 1,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
      });
      let calls = 0;
      const trusted = {
        validate: () => true as const,
        bind: () => ({
          callOnce: async () => ({
            content: `answer-${++calls}`,
            isAiGenerated: true,
            tokens: { input: 1, output: 0, total: 1, source: 'provider' as const },
            costUsd: 0.000001,
            costComplete: true,
          }),
          drain: async () => {},
        }),
      };
      expect(
        await runStrictWorker({
          owner,
          lease,
          store,
          writes,
          trusted,
          interruptAfterCheckpoint: (checkpoint) => checkpoint.machine.turnsTaken === 1,
        }),
      ).toEqual({
        status: 'interrupted',
        reason: 'Interrupted at clean boundary',
      });
      expect(store.load('root')?.children[0]).toMatchObject({
        openTurn: null,
        terminal: null,
        machine: { turnsTaken: 1 },
      });
      expect(calls).toBe(1);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(1);

      expect((await runStrictWorker({ owner, lease, store, writes, trusted })).status).toBe(
        'completed',
      );
      expect(calls).toBe(2);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(2);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(2);
      expect(store.load('root')?.recordedSpendUsd).toBeCloseTo(0.000002);
    } finally {
      db.close();
    }
  });

  it('replays live evidence and atomically publishes an actor and outcome', async () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
      const lease = { rootId: 'root', epoch: 1 };
      const store = createStrictV2WorkerReadStore(db, {
        engineRevision: 'strict-worker-v1',
        pricingVersion: 'token-v1',
        credentialScope: 'account:1',
      });
      let calls = 0;
      let drains = 0;
      const result = await runStrictWorker({
        owner,
        lease,
        store,
        writes: strictV2WorkerWrites({
          db,
          generation: 1,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
        }),
        trusted: {
          validate: () => true,
          bind: () => ({
            callOnce: async () => {
              calls++;
              return {
                content: 'answer',
                isAiGenerated: true,
                tokens: { input: 1, output: 0, total: 1, source: 'provider' },
                costUsd: 0.000001,
                costComplete: true,
              };
            },
            drain: async () => {
              drains++;
            },
          }),
        },
      });
      expect(result.status).toBe('completed');
      expect(calls).toBe(1);
      expect(drains).toBe(1);
      expect(store.load('root')).toMatchObject({
        children: [{ terminal: { status: 'completed' } }],
        recordedSpendUsd: 0.000001,
      });
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
    } finally {
      db.close();
    }
  });
});
