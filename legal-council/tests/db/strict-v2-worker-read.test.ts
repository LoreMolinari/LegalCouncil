import { describe, expect, it } from 'vitest';
import { createStrictV2WorkerReadStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;

describe('experimental strict v2 worker reads', () => {
  it('replays live checkpoints and refuses an unsettled call', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const store = createStrictV2WorkerReadStore(db, binding);
      const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
      const writes = strictV2WorkerWrites({
        db,
        generation: 1,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
      });
      const write = (expectedRevision: number) => ({
        lease: { rootId: 'root', epoch: 1 },
        childId: 'child',
        expectedRevision,
      });
      expect(store.load('root')?.children[0].revision).toBe(1);
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      writes.openTurn(
        owner,
        write(1),
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
      expect(store.load('root')?.children[0].revision).toBe(2);
      writes.dispatchActor(owner, write(2), 0, 'call');
      expect(() => store.load('root')).toThrow(/invalid or unsupported/i);
      writes.actorSucceeded(
        owner,
        write(3),
        0,
        'call',
        { content: 'answer', actType: 'written', isAiGenerated: true },
        {
          id: 'call',
          runId: 'child',
          provider: 'openai',
          model: 'm',
          costUsd: 0.000001,
          inputTokens: 1,
          outputTokens: 0,
        },
        true,
      );
      expect(store.load('root')).toMatchObject({
        children: [{ revision: 4 }],
        recordedSpendUsd: 0.000001,
      });
      expect(() =>
        createStrictV2WorkerReadStore(db, { ...binding, credentialScope: 'wrong' }).load('root'),
      ).toThrow(/invalid or unsupported/i);
      db.prepare('UPDATE strict_v2_checkpoints SET checkpoint_sha256 = ?').run('0'.repeat(64));
      expect(() => store.load('root')).toThrow();
    } finally {
      db.close();
    }
  });
});
