import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import {
  createStrictV2WorkerStore,
  verifyExperimentalStrictV2InFlight,
} from '../../src/services/strict-v2-experimental.js';
import { createStrictV2StoreActorWrites } from '../../src/db/strict-v2-store-actors.js';
import { createMachineState, advanceTurn } from '../../src/engine/state-machine.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';
import { PricingDayChanged } from '../../src/types/pricing-day.js';

const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
const lease = { rootId: 'root', epoch: 1 };
const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function adapter(db: Database.Database) {
  return createStrictV2WorkerStore(
    {
      db,
      generation: 1,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
    },
    binding,
    owner,
  );
}

function dispatched() {
  const { db, input } = strictV2InitialFixture();
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  const { writes } = adapter(db);
  const machine = createMachineState(
    input.snapshot.run.procedure,
    input.snapshot.run.root.profile,
    [],
  );
  machine.status = 'running';
  const turn = advanceTurn(machine);
  if (!turn) throw new Error('Missing turn');
  const write = (expectedRevision: number) => ({ lease, childId: 'child', expectedRevision });
  writes.openTurn(
    owner,
    write(1),
    save(machine, 1),
    openStrictTurn(turn, () => 1),
  );
  writes.dispatchActor(owner, write(2), 0, 'call');
  return { db, writes, write: write(3) };
}

describe('strict v2 rejected actor cost', () => {
  it('stops an actual worker without sending when the cost guard refuses', async () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const { store, writes } = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
          costGuard: () => 0,
        },
        binding,
        owner,
      );
      const call = vi.fn();
      const result = await runStrictWorker({
        owner,
        lease,
        store,
        writes,
        trusted: {
          validate: () => true,
          bind: () => ({ callOnce: call, drain: async () => {} }),
        },
      });
      expect(result).toEqual({
        status: 'error',
        reason: 'Dispatch refused without durable cap evidence',
      });
      expect(call).not.toHaveBeenCalled();
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(0);
      expect(store.load('root')?.children[0].openTurn?.actors[0].progress.state).toBe('pending');
    } finally {
      db.close();
    }
  });

  it('refuses an excessive prepared request through the validated store without dispatch writes', async () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const { store, writes } = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
          requireDispatchBound: true,
        },
        binding,
        owner,
      );
      const body = '{}';
      const callPrepared = vi.fn();
      const result = await runStrictWorker({
        owner,
        lease,
        store,
        writes,
        boundedDispatch: { tokensPerByte: 1, framingTokens: 0 },
        trusted: {
          validate: () => true,
          bind: () => ({
            prepare: () =>
              Object.freeze({
                body,
                bodySha256: createHash('sha256').update(body).digest('hex'),
                requestBytes: Buffer.byteLength(body),
                costUpperBoundUsd: 2.01,
              }),
            callPrepared,
            drain: async () => {},
          }),
        },
      });
      expect(result.status).toBe('stopped_at_cap');
      expect(callPrepared).not.toHaveBeenCalled();
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(store.load('root')?.children[0].openTurn?.actors[0].progress.state).toBe('pending');
      expect(store.load('root')?.children[0].terminal?.status).toBe('stopped_at_cap');
    } finally {
      db.close();
    }
  });

  it('atomically enforces and persists bounded request identity', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const { writes } = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
          requireDispatchBound: true,
        },
        binding,
        owner,
      );
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      const write = (expectedRevision: number) => ({ lease, childId: 'child', expectedRevision });
      writes.openTurn(
        owner,
        write(1),
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
      const bound = {
        version: 'strict-dispatch-bound-v1' as const,
        bodySha256: 'a'.repeat(64),
        requestBytes: 123,
        costUpperBoundUsd: 2,
      };
      expect(() => writes.dispatchActor(owner, write(2), 0, 'missing')).toThrow(/bounded request/);
      const refusal = writes.dispatchActor(owner, write(2), 0, 'excess', {
        ...bound,
        costUpperBoundUsd: 2.01,
      });
      expect(refusal).toMatchObject({ kind: 'cap_refused', checkpoint: { revision: 3 } });
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      expect(() => writes.dispatchActor(owner, write(3), 0, 'call', bound)).toThrow();
    } finally {
      db.close();
    }
  });

  it('accepts a bounded dispatch at the cap and persists its request identity', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const { writes } = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
          requireDispatchBound: true,
        },
        binding,
        owner,
      );
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      const write = (expectedRevision: number) => ({ lease, childId: 'child', expectedRevision });
      writes.openTurn(
        owner,
        write(1),
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
      const bound = {
        version: 'strict-dispatch-bound-v1' as const,
        bodySha256: 'a'.repeat(64),
        requestBytes: 123,
        costUpperBoundUsd: 2,
      };
      expect(writes.dispatchActor(owner, write(2), 0, 'accepted', bound)).toMatchObject({
        kind: 'created',
        checkpoint: { revision: 3 },
      });
      const receipt = db
        .prepare("SELECT receipt_bytes FROM strict_v2_call_receipts WHERE phase = 'dispatch'")
        .pluck()
        .get() as Buffer;
      expect(JSON.parse(receipt.toString())).toEqual({ bound });
      const checkpoint = db
        .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints')
        .pluck()
        .get() as Buffer;
      expect(JSON.parse(checkpoint.toString()).openTurn.actors[0].progress).toEqual({
        state: 'dispatched',
        callId: 'accepted',
      });
    } finally {
      db.close();
    }
  });

  it('rejects a stale pricing day before dispatch or cap refusal', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const { writes } = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
          requireDispatchBound: true,
        },
        binding,
        owner,
      );
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      const write = (expectedRevision: number) => ({ lease, childId: 'child', expectedRevision });
      writes.openTurn(
        owner,
        write(1),
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
      const checkpoint = db
        .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints')
        .pluck()
        .get();
      const reservation = db
        .prepare('SELECT status, owner_pid, cost_cap_usd FROM runs WHERE id = ?')
        .get('root');
      const journalCount = db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get();
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-16T00:00:00.000Z'));
      expect(() =>
        writes.dispatchActor(owner, write(2), 0, 'stale', {
          version: 'strict-dispatch-bound-v2',
          bodySha256: 'a'.repeat(64),
          requestBytes: 123,
          costUpperBoundUsd: 2.01,
          pricingDate: '2026-11-15',
        }),
      ).toThrow('Dispatch blocked: prepared pricing day changed');
      expect(() =>
        writes.dispatchActor(owner, write(2), 0, 'stale', {
          version: 'strict-dispatch-bound-v2',
          bodySha256: 'a'.repeat(64),
          requestBytes: 123,
          costUpperBoundUsd: 2.01,
          pricingDate: '2026-11-15',
        }),
      ).toThrow(PricingDayChanged);
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      expect(
        db.prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints').pluck().get(),
      ).toEqual(checkpoint);
      expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(journalCount);
      expect(
        db.prepare('SELECT status, owner_pid, cost_cap_usd FROM runs WHERE id = ?').get('root'),
      ).toEqual(reservation);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it.each([null, 0.25])(
    'persists incomplete cost %s as uncertain without publishing an unvalidated result',
    async (amount) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-v2-incomplete-cost-'));
      const path = join(directory, 'history.sqlite');
      const { db, input } = strictV2InitialFixture(path);
      let reopened: Database.Database | undefined;
      try {
        strictV2Write(db, () => createStrictV2InitialHistory(db, input));
        const { store, writes } = adapter(db);
        let calls = 0;
        let committed = 0;
        const options = {
          owner,
          lease,
          store,
          writes,
          trusted: {
            validate: () => true as const,
            bind: () => ({
              callOnce: async () => {
                calls++;
                return {
                  content: 'unverified answer',
                  isAiGenerated: true,
                  ...(amount === null ? {} : { costUsd: amount }),
                  costComplete: false,
                };
              },
              drain: async () => {},
            }),
          },
          onActorCommitted: () => {
            committed++;
          },
        };
        expect((await runStrictWorker(options)).status).toBe('uncertain');
        expect((await runStrictWorker(options)).status).toBe('uncertain');
        expect({ calls, committed }).toEqual({ calls: 1, committed: 0 });
        db.close();

        reopened = new Database(path);
        prepareStrictV2Writer(reopened);
        expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(reopened.pragma('foreign_key_check')).toEqual([]);
        expect(
          reopened
            .prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid')
            .pluck()
            .all(),
        ).toEqual(['dispatch', 'failure']);
        expect(reopened.prepare('SELECT cost_usd FROM cost_events').pluck().all()).toEqual(
          amount === null ? [] : [amount],
        );
        expect(reopened.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(0);
        const checkpoint = reopened
          .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints')
          .pluck()
          .get() as Buffer;
        expect(JSON.parse(checkpoint.toString()).openTurn.actors[0].progress.state).toBe(
          'uncertain',
        );
      } finally {
        reopened?.close();
        if (db.open) db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('rolls back an incomplete settlement when its known cost cannot be published', () => {
    const { db, writes, write } = dispatched();
    try {
      db.exec(
        "CREATE TEMP TRIGGER reject_cost BEFORE INSERT ON cost_events BEGIN SELECT RAISE(ABORT, 'storage failure'); END",
      );
      expect(() =>
        writes.actorSucceeded(
          owner,
          write,
          0,
          'call',
          { content: 'unverified answer', actType: 'written', isAiGenerated: true },
          { id: 'call', runId: 'child', provider: 'openai', model: 'm', costUsd: 0.25 },
          false,
        ),
      ).toThrow(/storage failure/);
      expect(
        db.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
      ).toEqual(['dispatch']);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(0);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(0);
      const checkpoint = db
        .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints')
        .pluck()
        .get() as Buffer;
      expect(JSON.parse(checkpoint.toString()).openTurn.actors[0].progress.state).toBe(
        'dispatched',
      );
    } finally {
      db.close();
    }
  });

  it('persists a rejected provider cost as uncertain without publishing success or calling again', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-v2-actor-cost-'));
    const path = join(directory, 'history.sqlite');
    const { db, input } = strictV2InitialFixture(path);
    let reopened: Database.Database | undefined;
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const { store, writes } = adapter(db);
      let calls = 0;
      let committed = 0;
      const options = {
        owner,
        lease,
        store,
        writes,
        trusted: {
          validate: () => true as const,
          bind: () => ({
            callOnce: async () => {
              calls++;
              return {
                content: 'provider answer',
                isAiGenerated: true,
                tokens: { input: 1, output: 0, total: 1, source: 'provider' as const },
                costUsd: 0.25,
                costComplete: true,
              };
            },
            drain: async () => {},
          }),
        },
        onActorCommitted: () => {
          committed++;
        },
      };
      expect((await runStrictWorker(options)).status).toBe('uncertain');
      expect({ calls, committed }).toEqual({ calls: 1, committed: 0 });
      expect(() => store.load('root')).toThrow();
      expect((await runStrictWorker(options)).status).toBe('uncertain');
      expect(calls).toBe(1);
      db.close();

      reopened = new Database(path);
      prepareStrictV2Writer(reopened);
      expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(reopened.pragma('foreign_key_check')).toEqual([]);
      expect(
        reopened.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
      ).toEqual(['dispatch', 'failure']);
      expect(reopened.prepare('SELECT id, run_id, cost_usd FROM cost_events').get()).toMatchObject({
        run_id: 'child',
        cost_usd: 0.25,
      });
      expect(reopened.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(0);
      expect(reopened.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(0);
      const checkpoint = reopened
        .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints')
        .pluck()
        .get() as Buffer;
      expect(JSON.parse(checkpoint.toString()).openTurn.actors[0].progress.state).toBe('uncertain');
      expect(reopened.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
        'running',
      );
    } finally {
      reopened?.close();
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not fall back after a storage failure', async () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      db.exec(
        "CREATE TRIGGER reject_cost BEFORE INSERT ON cost_events BEGIN SELECT RAISE(ABORT, 'storage failure'); END",
      );
      const { store, writes } = adapter(db);
      let calls = 0;
      const result = await runStrictWorker({
        owner,
        lease,
        store,
        writes,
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
      expect(result.status).toBe('uncertain');
      expect(calls).toBe(1);
      expect(db.prepare('SELECT phase FROM strict_v2_call_receipts').pluck().all()).toEqual([
        'dispatch',
      ]);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('does not retry when commit reports an ambiguous outcome', () => {
    const { db, write } = dispatched();
    try {
      const validate = vi.fn(() => {
        throw new Error('semantic rejection');
      });
      const writes = createStrictV2StoreActorWrites({
        options: {
          db,
          generation: 1,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
        },
        verifyInFlight: (rootId, callId) =>
          verifyExperimentalStrictV2InFlight(db, rootId, binding, callId),
        requireOwner: () => {},
        validate,
        schema: () => {},
      });
      const originalTransaction = db.transaction.bind(db);
      const transaction = vi.spyOn(db, 'transaction').mockImplementation(((
        callback: () => unknown,
      ) => {
        const operation = originalTransaction(callback);
        return Object.assign(() => operation(), {
          default: operation.default,
          deferred: operation.deferred,
          exclusive: operation.exclusive,
          immediate: () => {
            operation.immediate();
            throw new Error('ambiguous commit');
          },
        });
      }) as typeof db.transaction);
      expect(() =>
        writes.actorSucceeded(
          owner,
          write,
          0,
          'call',
          { content: 'answer', actType: 'written', isAiGenerated: true },
          { id: 'call', runId: 'child', provider: 'openai', model: 'm', costUsd: 0.25 },
          true,
        ),
      ).toThrow('ambiguous commit');
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(validate).toHaveBeenCalledTimes(1);
      expect(
        db.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
      ).toEqual(['dispatch', 'failure']);
      expect(db.prepare('SELECT cost_usd FROM cost_events').pluck().get()).toBe(0.25);
    } finally {
      vi.restoreAllMocks();
      db.close();
    }
  });

  it('commits valid success normally', () => {
    const { db, writes, write } = dispatched();
    try {
      const result = writes.actorSucceeded(
        owner,
        write,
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
      expect(result.checkpoint.openTurn?.actors[0].progress.state).toBe('succeeded');
      expect(
        db.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
      ).toEqual(['dispatch', 'success']);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('does not fabricate a cost for a complete success without one', () => {
    const { db, writes, write } = dispatched();
    try {
      expect(() =>
        writes.actorSucceeded(
          owner,
          write,
          0,
          'call',
          { content: 'answer', actType: 'written', isAiGenerated: true },
          null,
          true,
        ),
      ).toThrow();
      expect(db.prepare('SELECT phase FROM strict_v2_call_receipts').pluck().all()).toEqual([
        'dispatch',
      ]);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });
});
