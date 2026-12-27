import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { applyStrictSchemaV1 } from '../../src/db/strict-schema.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-integrity.js';
import { createStrictActors } from '../../src/db/strict-actors.js';
import { createStrictTurns } from '../../src/db/strict-turns.js';
import type { StrictActorValidator } from '../../src/db/strict-actors-view.js';
import type {
  ChildCheckpoint,
  ChildTerminal,
  MachineCheckpoint,
  OpenTurn,
  Write,
} from '../../src/types/run-store.js';

const machine: MachineCheckpoint = {
  position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
  status: 'running',
  turnResults: {},
  phaseSummary: [],
  error: null,
  turnsTaken: 0,
};
const turn: OpenTurn = {
  ordinal: 1,
  phaseId: 'phase',
  turn: { actor: ['lawyer', 'judge'], act: 'plea' },
  roundIndex: null,
  visible: true,
  actors: [
    { actorId: 'lawyer', progress: { state: 'pending' } },
    { actorId: 'judge', progress: { state: 'pending' } },
  ],
};
const write = (revision: number): Write => ({
  lease: { rootId: 'root', epoch: 1 },
  childId: 'child',
  expectedRevision: revision,
});
const result = { content: 'answer', actType: 'oral' as const, isAiGenerated: true };
const cost = (id: string) => ({
  id,
  runId: 'child',
  provider: 'openai',
  model: 'model',
  costUsd: 0,
});
const validator: StrictActorValidator = { validate: () => true }; // Deliberate test stub, not a semantic proof.
const terminal = (status: 'stopped' | 'stopped_at_cap'): ChildTerminal => ({
  status,
  sentenza: {
    run_id: 'child',
    procedure_id: 'civil',
    fatti: '',
    diritto: '',
    motivazione: '',
    dispositivo: '',
    normalized_outcome: 'not_applicable',
    labelled_simulata: true,
  },
});

describe('strict turn writes with actor receipts', () => {
  let dir: string;
  let db: Database.Database;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'strict-turns-'));
    db = new Database(join(dir, 'test.sqlite'));
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    applyMigrations(db);
    db.transaction(() => applyStrictSchemaV1(db))();
    db.exec(`INSERT INTO cases (id,procedure_type,role,proceeding_start_date) VALUES ('case','civil','attore','2025-01-01');
      INSERT INTO runs (id,case_id,status,parent_run_id,owner_pid) VALUES ('root','case','running',NULL,${process.pid}), ('child','case','running','root',NULL)`);
    const snapshot = {
      version: 1,
      root: { id: 'root', case_id: 'case' },
      children: [{ id: 'child', case_id: 'case' }],
      provider: { provider: 'openai', model: 'model' },
    };
    db.prepare('INSERT INTO strict_runs VALUES (?,1,?,?,0)').run(
      'root',
      canonicalJson(snapshot),
      canonicalJsonSha256(snapshot),
    );
    db.prepare("INSERT INTO strict_attempts VALUES ('root',1,?,'active','start',NULL)").run(
      process.pid,
    );
    const cp: ChildCheckpoint = {
      version: 1,
      childId: 'child',
      revision: 1,
      machine,
      openTurn: null,
      terminal: null,
    };
    db.prepare('INSERT INTO strict_checkpoints VALUES (?, ?, 1, 1, ?, ?)').run(
      'child',
      'root',
      canonicalJson(cp),
      canonicalJsonSha256(cp),
    );
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const scalar = (db: Database.Database, sql: string): unknown => db.prepare(sql).pluck().get();
  function settleBoth(visible = true): void {
    createStrictTurns(db, validator).openTurn(write(1), machine, { ...turn, visible });
    const actors = createStrictActors(db, validator);
    actors.dispatchActor(write(2), 0, 'a');
    actors.actorSucceeded(write(3), 0, 'a', result, cost('a'), true);
    actors.dispatchActor(write(4), 1, 'b');
    actors.actorSucceeded(write(5), 1, 'b', result, cost('b'), true);
  }
  it.each([true, false])(
    'retires a visible=%s turn without publishing transcripts twice',
    (visible) => {
      settleBoth(visible);
      const store = createStrictTurns(db, validator);
      const before = store.readTranscript('child');
      expect(before).toHaveLength(visible ? 2 : 0);
      const done = store.checkpointTurn(write(6), { ...machine, turnsTaken: 1 });
      expect(done.openTurn).toBeNull();
      expect(store.readTranscript('child')).toEqual(before);
      expect(scalar(db, 'SELECT COUNT(*) FROM cost_events')).toBe(2);
      const rootRevision = scalar(db, 'SELECT protocol_revision FROM strict_runs');
      expect(() => store.checkpointTurn(write(6), { ...machine, turnsTaken: 1 })).toThrow();
      expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(rootRevision);
      expect(store.readTranscript('child')).toEqual(before);
    },
  );
  it.each(['stopped', 'stopped_at_cap'] as const)('preserves partial success for %s', (status) => {
    const store = createStrictTurns(db, validator);
    store.openTurn(write(1), machine, turn);
    const actors = createStrictActors(db, validator);
    actors.dispatchActor(write(2), 0, 'a');
    actors.actorSucceeded(write(3), 0, 'a', result, cost('a'), true);
    const done = store.finishChild(write(4), { ...machine, status }, terminal(status));
    expect(done.openTurn?.actors.map((a) => a.progress.state)).toEqual(['succeeded', 'pending']);
    expect(done.openTurn?.actors[0].progress).toMatchObject({ result });
    expect(done.machine.error).toBeNull();
    expect(store.readTranscript('child')).toHaveLength(1);
    db.close();
    db = new Database(join(dir, 'test.sqlite'));
    const saved = JSON.parse(
      String(scalar(db, 'SELECT checkpoint_json FROM strict_checkpoints')),
    ) as ChildCheckpoint;
    expect(saved.openTurn).toEqual(done.openTurn);
    expect(saved.terminal).toEqual(done.terminal);
  });
  it('invokes validator before and after inside the transaction; a post failure rolls back all revisions', () => {
    const stages: string[] = [];
    const rejectAfter: StrictActorValidator = {
      validate(input) {
        expect(input.db.inTransaction).toBe(true);
        stages.push(input.stage);
        if (input.stage === 'after') throw new Error('secret');
        return true;
      },
    };
    expect(() => createStrictTurns(db, rejectAfter).openTurn(write(1), machine, turn)).toThrow(
      'Strict actor validation failed',
    );
    expect(stages).toEqual(['before', 'after']);
    expect(scalar(db, 'SELECT revision FROM strict_checkpoints')).toBe(1);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(0);
  });
  it('refuses a corrupt or missing success publication rather than retiring the turn', () => {
    settleBoth();
    db.exec("DELETE FROM transcripts WHERE id = 'strict:a'");
    expect(() => createStrictTurns(db, validator).checkpointTurn(write(6), machine)).toThrow();
    expect(scalar(db, 'SELECT revision FROM strict_checkpoints')).toBe(6);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(5);
  });
  it('checks semantic validation before and after retirement and terminalization', () => {
    settleBoth();
    const seen: string[] = [];
    const observe: StrictActorValidator = {
      validate(input) {
        const transition = input.transition as { action: { kind: string } };
        expect(input.db.inTransaction).toBe(true);
        seen.push(`${transition.action.kind}:${input.stage}`);
        return true;
      },
    };
    const store = createStrictTurns(db, observe);
    store.checkpointTurn(write(6), { ...machine, turnsTaken: 1 });
    store.finishChild(write(7), { ...machine, status: 'stopped' }, terminal('stopped'));
    expect(seen).toEqual([
      'checkpointTurn:before',
      'checkpointTurn:after',
      'finishChild:before',
      'finishChild:after',
    ]);
  });
  it('rolls back retirement when an after-validator rejects it', () => {
    settleBoth();
    const reject: StrictActorValidator = {
      validate(input) {
        if (input.stage === 'after') throw new Error('reject');
        return true;
      },
    };
    expect(() => createStrictTurns(db, reject).checkpointTurn(write(6), machine)).toThrow(
      /validation/,
    );
    expect(scalar(db, 'SELECT revision FROM strict_checkpoints')).toBe(6);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(5);
    expect(scalar(db, 'SELECT COUNT(*) FROM transcripts')).toBe(2);
    const cp = JSON.parse(
      String(scalar(db, 'SELECT checkpoint_json FROM strict_checkpoints')),
    ) as ChildCheckpoint;
    expect(cp.openTurn?.actors).toHaveLength(2);
  });
  it('rejects a mismatched owner and synchronous=NORMAL', () => {
    const store = createStrictTurns(db, validator);
    db.prepare('UPDATE strict_attempts SET owner_pid = ?').run(process.pid + 1);
    db.prepare('UPDATE runs SET owner_pid = ? WHERE id = ?').run(process.pid + 1, 'root');
    expect(() => store.openTurn(write(1), machine, turn)).toThrow(/lease/);
    db.prepare('UPDATE strict_attempts SET owner_pid = ?').run(process.pid);
    db.prepare('UPDATE runs SET owner_pid = ? WHERE id = ?').run(process.pid, 'root');
    db.pragma('synchronous = NORMAL');
    expect(() => store.openTurn(write(1), machine, turn)).toThrow(/synchronous/);
    expect(scalar(db, 'SELECT revision FROM strict_checkpoints')).toBe(1);
  });
  it('refuses a missing receipt and keeps the checkpoint', () => {
    settleBoth();
    db.exec('DROP TRIGGER strict_receipts_no_delete');
    db.exec("DELETE FROM strict_call_receipts WHERE call_id = 'a' AND operation = 'success'");
    expect(() => createStrictTurns(db, validator).checkpointTurn(write(6), machine)).toThrow(
      /receipt/,
    );
    expect(scalar(db, 'SELECT revision FROM strict_checkpoints')).toBe(6);
  });
  it('retires a fully settled turn after reopening its database', () => {
    settleBoth();
    db.close();
    db = new Database(join(dir, 'test.sqlite'));
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    const store = createStrictTurns(db, validator);
    const original = store.readTranscript('child');
    expect(store.checkpointTurn(write(6), { ...machine, turnsTaken: 1 }).openTurn).toBeNull();
    expect(store.readTranscript('child')).toEqual(original);
  });
  it('refuses altered cost publication', () => {
    settleBoth();
    db.exec("UPDATE cost_events SET cost_usd = 2 WHERE id = 'a'");
    expect(() => createStrictTurns(db, validator).checkpointTurn(write(6), machine)).toThrow(
      /cost/,
    );
    expect(scalar(db, 'SELECT revision FROM strict_checkpoints')).toBe(6);
  });
  it('rejects stale epochs, stale revisions, and nesting without writing', () => {
    const store = createStrictTurns(db, validator);
    expect(() =>
      store.openTurn({ ...write(1), lease: { rootId: 'root', epoch: 2 } }, machine, turn),
    ).toThrow();
    expect(() => store.openTurn(write(2), machine, turn)).toThrow();
    db.exec('BEGIN');
    expect(() => store.openTurn(write(1), machine, turn)).toThrow(/nest/);
    db.exec('ROLLBACK');
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(0);
  });
});
