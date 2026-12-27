import { describe, expect, it, vi } from 'vitest';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

describe('strict worker graceful stop with SQLite', () => {
  it('publishes a stopped child after draining without repeating its successful call', async () => {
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
      const call = vi.fn(async () => ({
        content: 'answer',
        isAiGenerated: true,
        tokens: { input: 1, output: 0, total: 1, source: 'provider' as const },
        costUsd: 0.000001,
        costComplete: true,
      }));
      const options = {
        owner,
        lease: { rootId: 'root', epoch: 1 },
        store,
        writes,
        signal: controller.signal,
        onActorCommitted: () => controller.abort(),
        trusted: {
          validate: () => true as const,
          bind: () => ({ callOnce: call, drain: async () => {} }),
        },
      };
      expect((await runStrictWorker(options)).status).toBe('stopped');
      expect(store.load('root')).toMatchObject({
        children: [{ openTurn: null, terminal: { status: 'stopped' } }],
        recordedSpendUsd: 0.000001,
      });
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect((await runStrictWorker(options)).status).toBe('stopped');
      expect(call).toHaveBeenCalledOnce();
    } finally {
      db.close();
    }
  });
});
