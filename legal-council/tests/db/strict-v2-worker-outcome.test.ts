import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { listOutcomeRows } from '../../src/db/run-reads.js';
import { buildStrictV2Outcomes } from '../../src/db/strict-v2-outcome-projection.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { listOutcomes } from '../../src/services/run-reads.js';
import { strictSentenza } from '../../src/engine/strict-worker-sentenza.js';
import { advanceTurn, completeTurn, createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import type { ChildTerminal, MachineCheckpoint } from '../../src/types/run-store.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';

let db: Database.Database;
afterEach(() => db?.close());

function fixture(status: ChildTerminal['status'] = 'stopped') {
  const result = strictV2InitialFixture();
  db = result.db;
  strictV2Write(db, () => createStrictV2InitialHistory(db, result.input));
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  const writes = strictV2WorkerWrites({
    db,
    generation: 1,
    processIdentity: owner.processIdentity,
    handshakeNonceId: owner.handshakeId,
  });
  const write = { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: 1 };
  const state = createMachineState(
    result.input.snapshot.run.procedure,
    result.input.snapshot.run.root.profile,
    [],
  );
  state.status = status;
  const machine = save(state, 0);
  const terminal: ChildTerminal = { status, sentenza: strictSentenza(state, 'child') };
  return { owner, writes, write, machine, terminal };
}

function counts() {
  return {
    outcomes: db.prepare('SELECT count(*) FROM run_outcomes').pluck().get(),
    journal: db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get(),
    receipts: db.prepare('SELECT count(*) FROM strict_v2_operation_receipts').pluck().get(),
    revision: db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get(),
    rootRevision: db.prepare('SELECT root_revision FROM strict_v2_roots').pluck().get(),
  };
}

describe('strict v2 worker outcome publication', () => {
  it('publishes a root-visible outcome with child ledger spend in the finish transaction', () => {
    const { owner, writes, write, machine, terminal } = fixture();
    db.prepare(
      `INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
      VALUES ('cost', 'child', 'now', 'mock', 'mock', 0.25)`,
    ).run();
    const checkpoint = writes.finishChild(owner, write, machine, terminal);
    expect(checkpoint.revision).toBe(2);
    expect(checkpoint.terminal).toEqual(terminal);
    expect(listOutcomeRows(db, 'root')).toMatchObject([
      {
        id: 'child',
        run_id: 'root',
        procedure_id: 'p',
        normalized_outcome: 'partial',
        total_spend_usd: 0.25,
        penal_outcome_json: null,
      },
    ]);
    expect(
      db
        .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision DESC LIMIT 1')
        .pluck()
        .get(),
    ).toBe('finish');
    expect(counts()).toEqual({
      outcomes: 1,
      journal: 2,
      receipts: 2,
      revision: 2,
      rootRevision: 2,
    });
    expect(() => adaptVerifiedStrictV2History(db, 'root')).toThrow();
    expect(() => writes.finishChild(owner, write, machine, terminal)).toThrow(/revision conflict/);
    expect(() =>
      writes.finishChild(owner, { ...write, expectedRevision: 2 }, machine, terminal),
    ).toThrow(/already terminal/);
  });

  it.each(['completed', 'stopped', 'stopped_at_cap'] as const)('stores %s status', (status) => {
    const { owner, writes, write, machine, terminal } = fixture(status);
    expect(writes.finishChild(owner, write, machine, terminal).terminal?.status).toBe(status);
  });

  it.each(['penal', 'civil', 'both'] as const)(
    'preserves %s parts in the outcome and checkpoint',
    (parts) => {
      const { owner, writes, write, machine, terminal } = fixture();
      if (parts !== 'civil')
        terminal.sentenza.penal_part = { normalized: '', dispositivo: 'penal\n⚖️' };
      if (parts !== 'penal')
        terminal.sentenza.civil_part = { normalized: 'different', statuizioni: 'civil\u0000text' };
      const checkpoint = writes.finishChild(owner, write, machine, terminal);
      const row = listOutcomeRows(db, 'root')[0];
      expect(checkpoint.terminal).toEqual(terminal);
      expect(buildStrictV2Outcomes([{ ...row, run_id: 'child' }])[0]).toEqual(terminal.sentenza);
      expect(listOutcomes(db, 'root')[0].penal_part).toEqual(terminal.sentenza.penal_part ?? null);
      const legacy = JSON.parse(row.penal_outcome_json!);
      if (parts !== 'civil') expect(legacy).toMatchObject(terminal.sentenza.penal_part!);
      else expect(legacy.normalized).toBeUndefined();
    },
  );

  it('stores a completed child after a real completed turn', () => {
    const { owner, writes, write } = fixture();
    const initial = strictV2InitialFixture();
    initial.db.close();
    const state = createMachineState(
      initial.input.snapshot.run.procedure,
      initial.input.snapshot.run.root.profile,
      [],
    );
    state.status = 'running';
    const turn = advanceTurn(state);
    if (!turn) throw new Error('Missing turn');
    writes.openTurn(owner, write, save(state, 1), {
      ordinal: 1,
      phaseId: 'phase',
      turn: { actor: 'a', act: 'plea' },
      roundIndex: null,
      visible: true,
      actors: [{ actorId: 'a', progress: { state: 'pending' } }],
    });
    writes.dispatchActor(owner, { ...write, expectedRevision: 2 }, 0, 'call');
    writes.actorSucceeded(
      owner,
      { ...write, expectedRevision: 3 },
      0,
      'call',
      { content: 'answer', actType: 'written', isAiGenerated: true },
      { id: 'call', runId: 'child', provider: 'mock', model: 'mock', costUsd: 0.1 },
      true,
    );
    completeTurn(state, 'phase', 'plea', 'answer');
    writes.checkpointTurn(owner, { ...write, expectedRevision: 4 }, save(state, 1));
    expect(advanceTurn(state)).toBeNull();
    const terminal: ChildTerminal = {
      status: 'completed',
      sentenza: strictSentenza(state, 'child'),
    };
    expect(
      writes.finishChild(owner, { ...write, expectedRevision: 5 }, save(state, 1), terminal)
        .terminal,
    ).toEqual(terminal);
  });

  it.each(['journal', 'receipt'] as const)('rolls back publication if %s insert fails', (table) => {
    const { owner, writes, write, machine, terminal } = fixture();
    const before = counts();
    const target = table === 'journal' ? 'strict_v2_journal' : 'strict_v2_operation_receipts';
    db.exec(`CREATE TEMP TRIGGER fail_finish BEFORE INSERT ON ${target}
      BEGIN SELECT RAISE(ABORT, 'injected finish failure'); END`);
    expect(() => writes.finishChild(owner, write, machine, terminal)).toThrow(
      /injected finish failure/,
    );
    expect(counts()).toEqual(before);
  });

  it('rolls back publication when the outcome insert fails', () => {
    const { owner, writes, write, machine, terminal } = fixture();
    const before = counts();
    db.exec(
      "CREATE TEMP TRIGGER fail_outcome AFTER INSERT ON run_outcomes BEGIN SELECT RAISE(ABORT, 'injected outcome failure'); END",
    );
    expect(() => writes.finishChild(owner, write, machine, terminal)).toThrow(
      /injected outcome failure/,
    );
    expect(counts()).toEqual(before);
  });

  it.each([
    'identity',
    'procedure',
    'label',
    'normalized',
    'civil-extra',
    'penal-missing',
    'civil-undefined',
    'penal-null',
    'machine',
    'owner',
    'epoch',
    'revision',
  ] as const)('rejects invalid %s without changes', (corruption) => {
    const { owner, writes, write, machine, terminal } = fixture();
    if (corruption === 'identity') terminal.sentenza.run_id = 'other';
    if (corruption === 'procedure') terminal.sentenza.procedure_id = 'other';
    if (corruption === 'label') Object.assign(terminal.sentenza, { labelled_simulata: false });
    if (corruption === 'normalized') terminal.sentenza.normalized_outcome = 'favourable';
    if (corruption === 'civil-extra')
      Object.assign(terminal.sentenza, {
        civil_part: { normalized: 'x', statuizioni: 'x', extra: true },
      });
    if (corruption === 'penal-missing')
      Object.assign(terminal.sentenza, { penal_part: { normalized: 'x' } });
    if (corruption === 'civil-undefined')
      Object.assign(terminal.sentenza, { civil_part: undefined });
    if (corruption === 'penal-null') Object.assign(terminal.sentenza, { penal_part: null });
    if (corruption === 'machine') machine.status = 'completed';
    if (corruption === 'owner') owner.handshakeId = 'other';
    if (corruption === 'epoch') write.lease.epoch = 2;
    if (corruption === 'revision') write.expectedRevision = 2;
    const before = counts();
    expect(() => writes.finishChild(owner, write, machine, terminal)).toThrow();
    expect(counts()).toEqual(before);
  });

  it.each(['duplicate', 'cross-link', 'negative', 'infinite', 'foreign-child'] as const)(
    'rejects %s evidence without changes',
    (corruption) => {
      const { owner, writes, write, machine, terminal } = fixture();
      if (corruption === 'duplicate')
        db.exec("INSERT INTO run_outcomes (id, run_id) VALUES ('child', 'root')");
      if (corruption === 'cross-link')
        db.exec("INSERT INTO run_outcomes (id, run_id) VALUES ('other', 'child')");
      if (corruption === 'negative' || corruption === 'infinite') {
        db.prepare(
          "INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd) VALUES ('bad', 'child', 'now', 'mock', 'mock', ?)",
        ).run(corruption === 'negative' ? -1 : Infinity);
      }
      if (corruption === 'foreign-child')
        db.exec("UPDATE runs SET parent_run_id = NULL WHERE id = 'child'");
      const before = counts();
      expect(() => writes.finishChild(owner, write, machine, terminal)).toThrow();
      expect(counts()).toEqual(before);
    },
  );

  it('rejects an outstanding dispatch at finish', () => {
    const { owner, writes, write, machine, terminal } = fixture();
    const running: MachineCheckpoint = { ...machine, status: 'running' };
    writes.openTurn(owner, write, running, {
      ordinal: 1,
      phaseId: 'phase',
      turn: { actor: 'a', act: 'plea' },
      roundIndex: null,
      visible: true,
      actors: [{ actorId: 'a', progress: { state: 'pending' } }],
    });
    writes.dispatchActor(owner, { ...write, expectedRevision: 2 }, 0, 'call');
    const before = counts();
    expect(() =>
      writes.finishChild(owner, { ...write, expectedRevision: 3 }, machine, terminal),
    ).toThrow();
    expect(counts()).toEqual(before);
  });
});
