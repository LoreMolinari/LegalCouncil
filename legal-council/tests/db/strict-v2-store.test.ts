import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createStrictV2Store } from '../../src/db/strict-v2-store.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { assertStrictV2DispatchBudget } from '../../src/db/strict-v2-dispatch-budget.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import { restoreStrictV2Protections } from './strict-v2-test-protections.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;

describe('strict v2 diagnostic RunStore', () => {
  it('loads a validated family and its child publications', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const store = createStrictV2Store(db, binding, validateStrictV2History);
      expect(store.load('missing')).toBeNull();
      expect(store.load('root')).toMatchObject({
        snapshot: { root: { id: 'root' } },
        children: [{ childId: 'child', revision: 5 }],
        recordedSpendUsd: 0.000001,
      });
      expect(store.readTranscript('child')).toMatchObject([
        { run_id: 'child', content: 'answer', is_ai_generated: true },
      ]);
      expect(store.readCostEvents('child')).toMatchObject([
        { provider: 'openai', cost_usd: 0.000001, total_tokens: 1 },
      ]);
      expect(() => store.readTranscript('root')).toThrow(/child not found/);
      expect(() => store.readCostEvents('missing')).toThrow(/child not found/);
    } finally {
      db.close();
    }
  });

  it('rejects live histories, wrong bindings and corrupted evidence', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const store = createStrictV2Store(db, binding, validateStrictV2History);
      expect(() => store.load('root')).toThrow(/invalid or unsupported/i);
      expect(() => store.readTranscript('child')).toThrow(/invalid or unsupported/i);
    } finally {
      db.close();
    }
    const fixture = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(fixture.db, fixture.input);
      const wrong = createStrictV2Store(
        fixture.db,
        { ...binding, credentialScope: 'different' },
        validateStrictV2History,
      );
      expect(() => wrong.load('root')).toThrow(/invalid or unsupported/i);
      fixture.db
        .prepare('UPDATE strict_v2_checkpoints SET checkpoint_sha256 = ?')
        .run('0'.repeat(64));
      const store = createStrictV2Store(fixture.db, binding, validateStrictV2History);
      expect(() => store.load('root')).toThrow();
      expect(() => store.readCostEvents('child')).toThrow();
    } finally {
      fixture.db.close();
    }
  });

  it('rejects nested reads and all mutations without changing evidence', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const store = createStrictV2Store(db, binding, validateStrictV2History);
      const before = db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get();
      const lease = { rootId: 'root', epoch: 1 };
      const write = { lease, childId: 'child', expectedRevision: 1 };
      const cp = input.checkpoints[0];
      expect(() => store.createSnapshot(lease, input.snapshot.run, input.checkpoints)).toThrow(
        /not implemented/,
      );
      expect(() => store.openTurn(write, cp.machine, cp.openTurn!)).toThrow(/not implemented/);
      expect(() => store.dispatchActor(write, 0, 'call')).toThrow(/not implemented/);
      expect(() =>
        store.actorSucceeded(
          write,
          0,
          'call',
          {
            content: '',
            actType: 'written',
            isAiGenerated: true,
          },
          null,
          false,
        ),
      ).toThrow(/not implemented/);
      expect(() => store.actorFailed(write, 0, 'call', 'error', null)).toThrow(/not implemented/);
      expect(() => store.checkpointTurn(write, cp.machine)).toThrow(/not implemented/);
      expect(() => store.finishChild(write, cp.machine, cp.terminal!)).toThrow(/not implemented/);
      db.transaction(() => {
        expect(() => store.load('root')).toThrow(/cannot nest/);
      })();
      expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(before);
    } finally {
      db.close();
    }
  });

  it('rejects missing schema and invalid identifiers rather than returning empty history', () => {
    const { db } = strictV2InitialFixture();
    try {
      const store = createStrictV2Store(db, binding, validateStrictV2History);
      expect(() => store.load('')).toThrow(/identifier/);
      db.exec('DROP TABLE strict_v2_resume_decisions');
      expect(() => store.load('missing')).toThrow(/schema/);
    } finally {
      db.close();
    }
  });

  it('detects foreign-key damage and inconsistent spend', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const wrongSpend = createStrictV2Store(db, binding, () => ({ ok: true, spendUsd: 0 }));
      expect(() => wrongSpend.load('root')).toThrow(/invalid or unsupported/i);
      db.pragma('foreign_keys = OFF');
      db.prepare(
        `INSERT INTO strict_v2_attempts
         VALUES ('missing', 1, 1, 'process', 'nonce', 'active', 'now', NULL)`,
      ).run();
      const store = createStrictV2Store(db, binding, validateStrictV2History);
      expect(() => store.load('root')).toThrow(/schema unavailable or invalid/);
      expect(() => store.load('missing')).toThrow(/schema unavailable or invalid/);
    } finally {
      db.close();
    }
  });
});

describe('experimental owner-bound strict v2 worker store', () => {
  it('rejects an initial checkpoint made before changing the procedure', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      input.snapshot.run.procedure.phases[0].turns.push({
        actor: 'a',
        act: 'reply',
        when: 'true',
      });
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const store = createStrictV2Store(db, binding, () => ({ ok: true, spendUsd: 0 }));
      const active = createStrictV2WorkerStore(
        { db, generation: 1, processIdentity: 'test-process', handshakeNonceId: 'nonce' },
        binding,
        { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' },
      ).store;
      expect(store.load('root')).not.toBeNull();
      expect(() => active.load('root')).toThrow(/invalid or unsupported/i);
    } finally {
      db.close();
    }
  });

  function setup(costGuard?: (rootId: string) => number | null) {
    const fixture = strictV2InitialFixture();
    strictV2Write(fixture.db, () => createStrictV2InitialHistory(fixture.db, fixture.input));
    const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
    const lease = { rootId: 'root', epoch: 1 };
    const adapter = createStrictV2WorkerStore(
      {
        db: fixture.db,
        generation: 1,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
        costGuard,
      },
      binding,
      owner,
    );
    return { ...fixture, ...adapter, owner, lease };
  }

  it('checks persisted spend atomically even when the caller permits dispatch', () => {
    const fixture = setup(() => 100);
    const { db, input, store, lease } = fixture;
    try {
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      store.openTurn(
        { lease, childId: 'child', expectedRevision: 1 },
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
      db.prepare(
        `INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
         VALUES ('existing', 'child', 'now', 'openai', 'm', 2)`,
      ).run();
      expect(() =>
        store.dispatchActor({ lease, childId: 'child', expectedRevision: 2 }, 0, 'call'),
      ).toThrow();
      expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(2);
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      expect(strictV2Write(db, () => assertStrictV2DispatchBudget(db, 'root', () => 100))).toBe(
        'cap_refused',
      );
    } finally {
      db.close();
    }
  });

  it('rejects invalid ledger values and requires a strict transaction', () => {
    const { db } = setup();
    try {
      expect(() => assertStrictV2DispatchBudget(db, 'root')).toThrow(/transaction/);
      const insert = db.prepare(
        `INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
         VALUES ('invalid', 'child', 'now', 'openai', 'm', ?)`,
      );
      for (const cost of [-1, 'invalid', Infinity]) {
        insert.run(cost);
        expect(() => strictV2Write(db, () => assertStrictV2DispatchBudget(db, 'root'))).toThrow(
          /invalid ledger/,
        );
        db.prepare("DELETE FROM cost_events WHERE id = 'invalid'").run();
      }
      expect(() => strictV2Write(db, () => assertStrictV2DispatchBudget(db, 'missing'))).toThrow(
        /invalid ledger/,
      );
      expect(strictV2Write(db, () => assertStrictV2DispatchBudget(db, 'root', () => 0))).toBe(
        'cap_refused',
      );
    } finally {
      db.close();
    }
  });

  function dispatchFirst(fixture: ReturnType<typeof setup>) {
    const { input, store, lease } = fixture;
    const machine = createMachineState(
      input.snapshot.run.procedure,
      input.snapshot.run.root.profile,
      [],
    );
    machine.status = 'running';
    const turn = advanceTurn(machine);
    if (!turn) throw new Error('Missing turn');
    store.openTurn(
      { lease, childId: 'child', expectedRevision: 1 },
      save(machine, 1),
      openStrictTurn(turn, () => 1),
    );
    store.dispatchActor({ lease, childId: 'child', expectedRevision: 2 }, 0, 'call');
    return { lease, childId: 'child', expectedRevision: 3 };
  }

  it('blocks unresolved and failed dispatches regardless of caller budget', () => {
    const fixture = setup(() => 100);
    const { db, store } = fixture;
    try {
      const write = dispatchFirst(fixture);
      expect(() =>
        strictV2Write(db, () => assertStrictV2DispatchBudget(db, 'root', () => 100)),
      ).toThrow(/unresolved durable dispatch/);
      store.actorFailed(write, 0, 'call', 'error', null);
      expect(() =>
        strictV2Write(db, () => assertStrictV2DispatchBudget(db, 'root', () => 100)),
      ).toThrow(/unresolved durable dispatch/);
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(2);
    } finally {
      db.close();
    }
  });

  it('allows dispatch budget checks after a complete successful settlement', () => {
    const fixture = setup();
    const { db, store } = fixture;
    try {
      const write = dispatchFirst(fixture);
      store.actorSucceeded(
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
      expect(() => strictV2Write(db, () => assertStrictV2DispatchBudget(db, 'root'))).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('scopes unresolved receipts to the root across children and generations', () => {
    const fixture = setup();
    const { db, input } = fixture;
    try {
      db.exec(`
        INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd)
        VALUES ('other-root', 'case', NULL, 'running', 2),
               ('other-child', 'case', 'other-root', 'running', 2);
      `);
      const other = structuredClone(input);
      other.snapshot.run.root.id = 'other-root';
      other.snapshot.run.children[0].id = 'other-child';
      other.checkpoints[0].childId = 'other-child';
      other.operationId = 'other-launch';
      strictV2Write(db, () => createStrictV2InitialHistory(db, other));
      dispatchFirst(fixture);
      expect(() =>
        strictV2Write(db, () => assertStrictV2DispatchBudget(db, 'other-root')),
      ).not.toThrow();

      db.exec(`
        INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd)
        VALUES ('sibling', 'case', 'root', 'running', 2);
        INSERT INTO strict_v2_checkpoints
        SELECT root_id, 'sibling', child_revision, checkpoint_bytes, checkpoint_sha256
        FROM strict_v2_checkpoints WHERE child_id = 'child';
        INSERT INTO strict_v2_attempts
        VALUES ('root', 2, 1, 'old-process', 'old-nonce', 'orphaned', 'now', 'now');
        DROP TRIGGER strict_v2_call_receipts_no_update;
        UPDATE strict_v2_call_receipts SET child_id = 'sibling', generation = 2
        WHERE call_id = 'call' AND phase = 'dispatch';
      `);
      expect(() => strictV2Write(db, () => assertStrictV2DispatchBudget(db, 'root'))).toThrow(
        /unresolved durable dispatch/,
      );
    } finally {
      db.close();
    }
  });

  it('drives the real worker and publishes one durable call and outcome', async () => {
    const { db, store, writes, owner, lease } = setup();
    try {
      let calls = 0;
      const result = await runStrictWorker({
        store,
        writes,
        owner,
        lease,
        trusted: {
          validate: () => true,
          bind: () => ({
            callOnce: async () => {
              calls++;
              expect(
                db
                  .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'dispatch'")
                  .pluck()
                  .get(),
              ).toBe(1);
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
        recordedSpendUsd: 0.000001,
        children: [{ terminal: { status: 'completed' } }],
      });
      expect(store.readTranscript('child')).toHaveLength(1);
      expect(store.readCostEvents('child')).toHaveLength(1);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
    } finally {
      db.close();
    }
  });

  it('rolls back invalid transitions and rejects stale identities and nested writes', () => {
    const { db, input, store, writes, owner, lease } = setup();
    try {
      const write = { lease, childId: 'child', expectedRevision: 1 };
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      const open = openStrictTurn(turn, () => 1);
      const bad = structuredClone(open);
      bad.phaseId = 'wrong';
      expect(() => store.openTurn(write, save(machine, 1), bad)).toThrow();
      expect(store.load('root')?.children[0].revision).toBe(1);
      expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(1);
      expect(() =>
        writes.openTurn({ ...owner, handshakeId: 'wrong' }, write, save(machine, 1), open),
      ).toThrow(/identity/);
      db.transaction(() => {
        expect(() => store.openTurn(write, save(machine, 1), open)).toThrow(/cannot nest/);
      })();
      expect(store.openTurn(write, save(machine, 1), open).revision).toBe(2);
      expect(() => store.openTurn(write, save(machine, 1), open)).toThrow();
      expect(() => store.dispatchActor({ ...write, expectedRevision: 2 }, 0, '')).toThrow();
      expect(store.load('root')?.children[0].revision).toBe(2);
      expect(store.dispatchActor({ ...write, expectedRevision: 2 }, 0, 'call').revision).toBe(3);
      expect(() => store.dispatchActor({ ...write, expectedRevision: 2 }, 0, 'call')).toThrow();
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'dispatch'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(() => store.load('root')).toThrow();
      expect(() =>
        store.actorSucceeded(
          { ...write, expectedRevision: 3 },
          0,
          'call',
          { content: 'answer', actType: 'written', isAiGenerated: true },
          {
            id: 'call',
            runId: 'child',
            provider: 'openai',
            model: 'wrong',
            costUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
          },
          true,
        ),
      ).toThrow();
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'success'")
          .pluck()
          .get(),
      ).toBe(0);
      expect(db.prepare('SELECT cost_usd FROM cost_events').pluck().get()).toBe(0);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(0);
      const checkpoint = db
        .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints')
        .pluck()
        .get() as Buffer;
      expect(JSON.parse(checkpoint.toString()).openTurn.actors[0].progress).toEqual({
        state: 'uncertain',
        callId: 'call',
        error: 'Provider or resolution failed; outcome uncertain',
      });
      expect(() =>
        store.actorFailed({ ...write, expectedRevision: 3 }, 0, 'call', 'secret-token', null),
      ).toThrow();
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'failure'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(() => store.load('root')).toThrow();
    } finally {
      db.close();
    }
  });

  it('retains known lower-bound cost and blocks further work on incomplete success', async () => {
    const { db, store, writes, owner, lease } = setup();
    try {
      let calls = 0;
      const result = await runStrictWorker({
        store,
        writes,
        owner,
        lease,
        trusted: {
          validate: () => true,
          bind: () => ({
            callOnce: async () => {
              calls++;
              return { content: 'answer', isAiGenerated: true, costUsd: 0.25, costComplete: false };
            },
            drain: async () => {},
          }),
        },
      });
      expect(result.status).toBe('uncertain');
      expect(calls).toBe(1);
      expect(db.prepare('SELECT cost_usd, input_tokens FROM cost_events').get()).toEqual({
        cost_usd: 0.25,
        input_tokens: null,
      });
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'success'")
          .pluck()
          .get(),
      ).toBe(0);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'failure'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(0);
      const checkpoint = db
        .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints')
        .pluck()
        .get() as Buffer;
      expect(JSON.parse(checkpoint.toString()).openTurn.actors[0].progress.state).toBe('uncertain');
      expect(() => store.load('root')).toThrow();
      expect(() =>
        store.dispatchActor({ lease, childId: 'child', expectedRevision: 4 }, 0, 'retry'),
      ).toThrow();
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
    } finally {
      db.close();
    }
  });

  it('retains a provider failure cost without persisting the provider error', async () => {
    const { db, store, writes, owner, lease } = setup();
    try {
      const result = await runStrictWorker({
        store,
        writes,
        owner,
        lease,
        trusted: {
          validate: () => true,
          bind: () => ({
            callOnce: async () => {
              throw Object.assign(new Error('private credential'), { costUsd: 0.75 });
            },
            drain: async () => {},
          }),
        },
      });
      expect(result.status).toBe('uncertain');
      expect(db.prepare('SELECT cost_usd, input_tokens FROM cost_events').get()).toEqual({
        cost_usd: 0.75,
        input_tokens: null,
      });
      const receipt = db
        .prepare("SELECT receipt_bytes FROM strict_v2_call_receipts WHERE phase = 'failure'")
        .pluck()
        .get() as Buffer;
      expect(receipt.toString()).not.toContain('private credential');
      expect(() => store.load('root')).toThrow();
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
    } finally {
      db.close();
    }
  });

  it('rejects corrupted in-flight evidence and wrong binding before settlement', () => {
    const fixture = setup();
    const { db, store, owner, lease } = fixture;
    try {
      const write = dispatchFirst(fixture);
      const wrong = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
        },
        { ...binding, credentialScope: 'different' },
        owner,
      ).store;
      expect(() => wrong.actorFailed(write, 0, 'call', 'error', null)).toThrow();
      db.prepare('UPDATE strict_v2_checkpoints SET checkpoint_sha256 = ?').run('0'.repeat(64));
      expect(() => store.actorFailed(write, 0, 'call', 'error', null)).toThrow();
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'failure'")
          .pluck()
          .get(),
      ).toBe(0);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(0);
      expect(() => store.load(lease.rootId)).toThrow();
    } finally {
      db.close();
    }
  });

  it('rejects an in-flight root revision gap before settlement', () => {
    const fixture = setup();
    const { db, store } = fixture;
    try {
      const write = dispatchFirst(fixture);
      db.prepare("UPDATE strict_v2_roots SET root_revision = 4 WHERE root_id = 'root'").run();
      expect(() => store.actorFailed(write, 0, 'call', 'error', null)).toThrow();
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'failure'")
          .pluck()
          .get(),
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it('rejects an altered dispatch receipt even when its envelopes agree', () => {
    const fixture = setup();
    const { db, store } = fixture;
    try {
      const write = dispatchFirst(fixture);
      const operation = db
        .prepare(
          "SELECT operation_id, arguments_bytes FROM strict_v2_journal WHERE operation_type = 'call_dispatch'",
        )
        .get() as { operation_id: string; arguments_bytes: Buffer };
      const envelope = JSON.parse(operation.arguments_bytes.toString()) as {
        arguments: { receipt: unknown };
      };
      envelope.arguments.receipt = { unexpected: true };
      const args = strictV2Encode(envelope);
      const receipt = strictV2Encode(envelope.arguments.receipt);
      db.exec(`
        DROP TRIGGER strict_v2_journal_no_update;
        DROP TRIGGER strict_v2_operation_receipts_no_update;
        DROP TRIGGER strict_v2_call_receipts_no_update;
      `);
      db.prepare(
        'UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
      ).run(Buffer.from(args.json), args.sha256, operation.operation_id);
      db.prepare(
        'UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
      ).run(Buffer.from(args.json), args.sha256, operation.operation_id);
      db.prepare(
        "UPDATE strict_v2_call_receipts SET receipt_bytes = ?, receipt_sha256 = ? WHERE call_id = 'call'",
      ).run(Buffer.from(receipt.json), receipt.sha256);
      restoreStrictV2Protections(db, [
        'strict_v2_journal_no_update',
        'strict_v2_operation_receipts_no_update',
        'strict_v2_call_receipts_no_update',
      ]);
      expect(() => store.actorFailed(write, 0, 'call', 'error', null)).toThrow(/dispatch receipt/);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'failure'")
          .pluck()
          .get(),
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it('rejects a root revision gap before dispatch', () => {
    const fixture = setup();
    const { db, store, input, lease } = fixture;
    try {
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      store.openTurn(
        { lease, childId: 'child', expectedRevision: 1 },
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
      db.prepare("UPDATE strict_v2_roots SET root_revision = 3 WHERE root_id = 'root'").run();
      expect(() =>
        store.dispatchActor({ lease, childId: 'child', expectedRevision: 2 }, 0, 'call'),
      ).toThrow(/revision/);
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('commits a complete worker run to a file-backed database', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-v2-store-'));
    const path = join(directory, 'store.db');
    const { db, input } = strictV2InitialFixture(path);
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
      const lease = { rootId: 'root', epoch: 1 };
      const { store, writes } = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
        },
        binding,
        owner,
      );
      const result = await runStrictWorker({
        store,
        writes,
        owner,
        lease,
        trusted: {
          validate: () => true,
          bind: () => ({
            callOnce: async () => ({
              content: 'answer',
              isAiGenerated: true,
              tokens: { input: 1, output: 0, total: 1, source: 'provider' },
              costUsd: 0.000001,
              costComplete: true,
            }),
            drain: async () => {},
          }),
        },
      });
      expect(result.status).toBe('completed');
      const reopened = new Database(path, { readonly: true });
      try {
        expect(
          createStrictV2WorkerStore(
            {
              db: reopened,
              generation: 1,
              processIdentity: owner.processIdentity,
              handshakeNonceId: owner.handshakeId,
            },
            binding,
            owner,
          ).store.load('root'),
        ).toMatchObject({ recordedSpendUsd: 0.000001 });
      } finally {
        reopened.close();
      }
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
