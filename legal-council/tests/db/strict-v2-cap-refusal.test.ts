import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { replayStrictV2Event } from '../../src/engine/strict-validator-v2-replay.js';
import {
  initialStrictV2Replay,
  validateStrictV2ActiveHistory,
} from '../../src/engine/strict-validator-v2.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { StrictV2Event, StrictV2JournalEntry } from '../../src/types/strict-v2-history.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';

const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
const lease = { rootId: 'root', epoch: 1 };
const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const bound = {
  version: 'strict-dispatch-bound-v1' as const,
  bodySha256: 'a'.repeat(64),
  requestBytes: 1,
  costUpperBoundUsd: 2.01,
};

function adapter(db: Database.Database) {
  return createStrictV2WorkerStore(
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
}

function addSibling(
  db: Database.Database,
  input: ReturnType<typeof strictV2InitialFixture>['input'],
) {
  db.exec(
    "INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd) VALUES ('sibling', 'case', 'root', 'running', 2)",
  );
  input.snapshot.run.root.n_runs = 2;
  input.snapshot.run.children[0].n_runs = 2;
  input.snapshot.run.children.push({ ...input.snapshot.run.children[0], id: 'sibling' });
  input.checkpoints.push({ ...structuredClone(input.checkpoints[0]), childId: 'sibling' });
}

function prepared(costUpperBoundUsd: number) {
  const body = '{}';
  return Object.freeze({
    body,
    bodySha256: createHash('sha256').update(body).digest('hex'),
    requestBytes: Buffer.byteLength(body),
    costUpperBoundUsd,
  });
}

describe('durable pre-dispatch cap refusal', () => {
  it('preserves partial success and stops remaining children after reopening', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-cap-refusal-'));
    const path = join(directory, 'history.sqlite');
    const { db, input } = strictV2InitialFixture(path);
    let reopened: Database.Database | undefined;
    try {
      addSibling(db, input);
      input.snapshot.run.procedure.roles.push({ id: 'b', kind: 'judge', selectable: false });
      input.snapshot.run.procedure.phases[0].turns[0].actor = ['a', 'b'];
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const { store, writes } = adapter(db);
      const prepare = vi.fn().mockReturnValueOnce(prepared(1)).mockReturnValue(prepared(2));
      const callPrepared = vi.fn(async () => ({
        content: 'first actor answer',
        isAiGenerated: true,
        tokens: { input: 1, output: 0, total: 1, source: 'provider' as const },
        costUsd: 0.000001,
        costComplete: true,
      }));
      const result = await runStrictWorker({
        owner,
        lease,
        store,
        writes,
        boundedDispatch: { tokensPerByte: 1, framingTokens: 0 },
        trusted: {
          validate: () => true,
          bind: () => ({ prepare, callPrepared, drain: async () => {} }),
        },
      });
      expect(result.status).toBe('stopped_at_cap');
      expect(callPrepared).toHaveBeenCalledTimes(1);
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(
        db.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
      ).toEqual(['dispatch', 'success']);
      expect(db.prepare('SELECT run_id, cost_usd FROM cost_events').all()).toEqual([
        { run_id: 'child', cost_usd: 0.000001 },
      ]);
      expect(db.prepare('SELECT run_id, content FROM transcripts').all()).toEqual([
        { run_id: 'child', content: 'first actor answer' },
      ]);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'cap_refusal'")
          .pluck()
          .get(),
      ).toBe(1);
      db.close();
      reopened = new Database(path);
      prepareStrictV2Writer(reopened);
      expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(reopened.pragma('foreign_key_check')).toEqual([]);
      const history = adaptVerifiedStrictV2History(reopened, 'root');
      expect(validateStrictV2ActiveHistory(history, binding).ok).toBe(true);
      const loaded = adapter(reopened).store.load('root')!;
      expect(loaded.capRefused).toBe(true);
      expect(loaded.children.map((child) => child.terminal?.status)).toEqual([
        'stopped_at_cap',
        'stopped_at_cap',
      ]);
      expect(loaded.children[0].openTurn?.actors.map((actor) => actor.progress.state)).toEqual([
        'succeeded',
        'pending',
      ]);
      expect(loaded.children[1].openTurn).toBeNull();
    } finally {
      reopened?.close();
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses a sibling dispatch based on previously committed child spend', async () => {
    const { db, input } = strictV2InitialFixture();
    try {
      addSibling(db, input);
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const { store, writes } = adapter(db);
      const callPrepared = vi.fn(async () => ({
        content: 'child answer',
        isAiGenerated: true,
        tokens: { input: 1, output: 0, total: 1, source: 'provider' as const },
        costUsd: 0.000001,
        costComplete: true,
      }));
      const result = await runStrictWorker({
        owner,
        lease,
        store,
        writes,
        boundedDispatch: { tokensPerByte: 1, framingTokens: 0 },
        trusted: {
          validate: () => true,
          bind: () => ({
            prepare: vi.fn().mockReturnValueOnce(prepared(1)).mockReturnValue(prepared(2)),
            callPrepared,
            drain: async () => {},
          }),
        },
      });
      expect(result.status).toBe('stopped_at_cap');
      expect(callPrepared).toHaveBeenCalledTimes(1);
      expect(db.prepare('SELECT run_id, cost_usd FROM cost_events').all()).toEqual([
        { run_id: 'child', cost_usd: 0.000001 },
      ]);
      expect(
        db
          .prepare("SELECT child_id FROM strict_v2_journal WHERE operation_type = 'cap_refusal'")
          .pluck()
          .all(),
      ).toEqual(['sibling']);
      const loaded = store.load('root')!;
      expect(loaded.children.map((child) => child.terminal?.status)).toEqual([
        'completed',
        'stopped_at_cap',
      ]);
      expect(loaded.children[1].openTurn?.actors[0].progress.state).toBe('pending');
      expect(
        validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, 'root'), binding).ok,
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('rejects rehashed refusal bounds that are malformed or do not exceed the cap', async () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const { store, writes } = adapter(db);
      await runStrictWorker({
        owner,
        lease,
        store,
        writes,
        boundedDispatch: { tokensPerByte: 1, framingTokens: 0 },
        trusted: {
          validate: () => true,
          bind: () => ({
            prepare: () => prepared(2.01),
            callPrepared: vi.fn(),
            drain: async () => {},
          }),
        },
      });
      const history = adaptVerifiedStrictV2History(db, 'root');
      expect(validateStrictV2ActiveHistory(history, binding).ok).toBe(true);
      const index = history.journal.findIndex(
        (bytes) => (strictV2Decode(bytes) as StrictV2JournalEntry).event.type === 'cap_refusal',
      );
      expect(index).toBeGreaterThan(-1);
      for (const changedBound of [
        { ...bound, costUpperBoundUsd: 2 },
        { ...bound, bodySha256: 'invalid' },
      ]) {
        const changed = structuredClone(history);
        for (let current = index; current < changed.journal.length; current++) {
          const entry = strictV2Decode(changed.journal[current]) as StrictV2JournalEntry;
          if (entry.event.type === 'cap_refusal') entry.event.bound = changedBound;
          entry.previousSha256 = current === 0 ? null : changed.journal[current - 1].sha256;
          changed.journal[current] = strictV2Encode(entry);
          changed.operationReceipts[current].journalSha256 = changed.journal[current].sha256;
        }
        expect(validateStrictV2ActiveHistory(changed, binding).ok).toBe(false);
      }
    } finally {
      db.close();
    }
  });

  it('blocks refusal while another actor is in flight and blocks dispatch after refusal', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      addSibling(db, input);
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const { store, writes } = adapter(db);
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      const write = (childId: string, expectedRevision: number) => ({
        lease,
        childId,
        expectedRevision,
      });
      writes.openTurn(
        owner,
        write('child', 1),
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
      const siblingMachine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      siblingMachine.status = 'running';
      const siblingTurn = advanceTurn(siblingMachine);
      if (!siblingTurn) throw new Error('Missing sibling turn');
      writes.openTurn(
        owner,
        write('sibling', 1),
        save(siblingMachine, 1),
        openStrictTurn(siblingTurn, () => 1),
      );
      writes.dispatchActor(owner, write('child', 2), 0, 'inflight', {
        ...bound,
        costUpperBoundUsd: 1,
      });
      expect(() => writes.dispatchActor(owner, write('sibling', 2), 0, 'refused', bound)).toThrow();
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'cap_refusal'")
          .pluck()
          .get(),
      ).toBe(0);
      writes.actorSucceeded(
        owner,
        write('child', 3),
        0,
        'inflight',
        { content: 'answer', actType: 'written', isAiGenerated: true },
        {
          id: 'inflight',
          runId: 'child',
          provider: 'openai',
          model: 'm',
          costUsd: 0.000001,
          inputTokens: 1,
          outputTokens: 0,
        },
        true,
      );
      expect(writes.dispatchActor(owner, write('sibling', 2), 0, 'refused', bound)).toMatchObject({
        kind: 'cap_refused',
        checkpoint: { revision: 3 },
      });
      expect(() =>
        writes.dispatchActor(owner, write('sibling', 3), 0, 'later', {
          ...bound,
          costUpperBoundUsd: 0,
        }),
      ).toThrow();
      expect(
        db.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
      ).toEqual(['dispatch', 'success']);
      expect(store.load('root')?.capRefused).toBe(true);
      const history = adaptVerifiedStrictV2History(db, 'root');
      const state = initialStrictV2Replay(input.snapshot);
      for (const bytes of history.journal) {
        const entry = strictV2Decode(bytes) as StrictV2JournalEntry;
        replayStrictV2Event(state, entry.event, entry.generation);
      }
      const refusal = history.journal
        .map((bytes) => (strictV2Decode(bytes) as StrictV2JournalEntry).event)
        .find(
          (event): event is Extract<StrictV2Event, { type: 'cap_refusal' }> =>
            event.type === 'cap_refusal',
        )!;
      expect(() => replayStrictV2Event(state, refusal, 1)).toThrow();
    } finally {
      db.close();
    }
  });
});
