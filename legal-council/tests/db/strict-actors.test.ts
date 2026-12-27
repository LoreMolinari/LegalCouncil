import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { applyStrictSchemaV1 } from '../../src/db/strict-schema.js';
import {
  canonicalJson,
  canonicalJsonSha256,
  verifyCanonicalJson,
} from '../../src/db/strict-integrity.js';
import { createStrictActors, type StrictActorOperations } from '../../src/db/strict-actors.js';
import { createStrictTurns } from '../../src/db/strict-turns.js';
import type { StrictActorValidator } from '../../src/db/strict-actors-view.js';
import type { CostRecord, Write } from '../../src/types/run-store.js';

// Test-only stub: production must inject a real history and redaction validator.
const validator: StrictActorValidator = { validate: () => true };
const result = { content: 'answer', actType: 'oral' as const, isAiGenerated: true };
const cost = (child = 'c1', amount = 0, callId = 'call'): CostRecord => ({
  id: callId,
  runId: child,
  provider: 'openai',
  model: 'model',
  costUsd: amount,
});
const write = (revision: number, childId = 'c1'): Write => ({
  lease: { rootId: 'root', epoch: 1 },
  childId,
  expectedRevision: revision,
});
function checkpoint(childId: string, visible = true) {
  return {
    version: 1,
    childId,
    revision: 1,
    machine: {
      status: 'running',
      position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
      turnResults: {},
      phaseSummary: [],
      error: null,
      turnsTaken: 1,
    },
    terminal: null,
    openTurn: {
      ordinal: 1,
      phaseId: 'phase',
      turn: { actor: ['lawyer', 'judge'], act: 'plea' },
      roundIndex: null,
      visible,
      actors: [
        { actorId: 'lawyer', progress: { state: 'pending' } },
        { actorId: 'judge', progress: { state: 'pending' } },
      ],
    },
  };
}

describe('isolated strict actor writes', () => {
  let dir: string;
  let db: Database.Database;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'strict-actors-'));
    db = new Database(join(dir, 'test.sqlite'));
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    applyMigrations(db);
    db.transaction(() => applyStrictSchemaV1(db))();
    db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date) VALUES ('case', 'civil', 'attore', '2025-01-01');
      INSERT INTO runs (id, case_id, status, parent_run_id, owner_pid) VALUES
      ('root', 'case', 'running', NULL, ${process.pid}), ('c1', 'case', 'running', 'root', NULL), ('c2', 'case', 'running', 'root', NULL)`);
    const snapshot = {
      version: 1,
      root: { id: 'root', case_id: 'case' },
      children: [
        { id: 'c1', case_id: 'case' },
        { id: 'c2', case_id: 'case' },
      ],
      provider: { provider: 'openai', model: 'model' },
    };
    db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run(
      'root',
      canonicalJson(snapshot),
      canonicalJsonSha256(snapshot),
    );
    db.prepare("INSERT INTO strict_attempts VALUES ('root', 1, ?, 'active', 'start', NULL)").run(
      process.pid,
    );
    for (const id of ['c1', 'c2']) {
      const cp = checkpoint(id, id === 'c1');
      db.prepare('INSERT INTO strict_checkpoints VALUES (?, ?, 1, 1, ?, ?)').run(
        id,
        'root',
        canonicalJson(cp),
        canonicalJsonSha256(cp),
      );
    }
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const scalar = (db: Database.Database, sql: string): unknown => db.prepare(sql).pluck().get();
  it.each(['dispatched', 'uncertain', 'incomplete'] as const)(
    'blocks a sibling when a %s call is absent from its owner checkpoint',
    (state) => {
      const store = createStrictActors(db, validator);
      store.dispatchActor(write(1), 0, 'ambiguous');
      if (state === 'uncertain') store.actorFailed(write(2), 0, 'ambiguous', 'failed', null);
      if (state === 'incomplete')
        store.actorSucceeded(write(2), 0, 'ambiguous', result, null, false);
      // Simulate a semantically corrupt but correctly hashed checkpoint; this permissive test
      // validator deliberately does not catch the corruption. The call journal must still block.
      const corrupt = { ...checkpoint('c1'), revision: state === 'dispatched' ? 2 : 3 };
      db.prepare(
        "UPDATE strict_checkpoints SET revision = ?, checkpoint_json = ?, checkpoint_sha256 = ? WHERE child_id = 'c1'",
      ).run(corrupt.revision, canonicalJson(corrupt), canonicalJsonSha256(corrupt));
      const rootRevision = scalar(db, 'SELECT protocol_revision FROM strict_runs');
      expect(() => store.dispatchActor(write(1, 'c2'), 0, 'other')).toThrow(/ambiguous/i);
      expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(1);
      expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(rootRevision);
    },
  );
  it.each(['missing receipt', 'changed cost', 'missing transcript'] as const)(
    'blocks sibling dispatch when a completed call has %s',
    (damage) => {
      const store = createStrictActors(db, validator);
      store.dispatchActor(write(1), 0, 'done');
      store.actorSucceeded(write(2), 0, 'done', result, cost('c1', 0, 'done'), true);
      if (damage === 'missing receipt') {
        db.exec('DROP TRIGGER strict_receipts_no_delete');
        db.exec(
          "DELETE FROM strict_call_receipts WHERE call_id = 'done' AND operation = 'success'",
        );
      } else if (damage === 'changed cost') {
        db.exec("UPDATE cost_events SET cost_usd = 1 WHERE id = 'done'");
      } else {
        db.exec("DELETE FROM transcripts WHERE id = 'strict:done'");
      }
      expect(() => store.dispatchActor(write(1, 'c2'), 0, 'other')).toThrow();
      expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(1);
      expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(2);
    },
  );
  it('rejects a pre-existing transcript identity before dispatching a hidden actor', () => {
    db.exec(
      "INSERT INTO transcripts (id,run_id,sequence_number,actor,act_type,content) VALUES ('strict:hidden','c1',1,'x','oral','x')",
    );
    const store = createStrictActors(db, validator);
    expect(() => store.dispatchActor(write(1, 'c2'), 0, 'hidden')).toThrow(/identity/);
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(0);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(0);
  });
  it('dispatches before committing visible zero cost with child-local sequence and stable actor identity', () => {
    const store: StrictActorOperations = createStrictActors(db, validator);
    db.exec(
      "INSERT INTO transcripts (id,run_id,sequence_number,actor,act_type,content) VALUES ('old','c1',7,'old','oral','x'), ('other','c2',100,'x','oral','x')",
    );
    const dispatched = store.dispatchActor(write(1), 0, 'call-1');
    expect(dispatched.openTurn?.actors[0].progress).toEqual({
      state: 'dispatched',
      callId: 'call-1',
    });
    expect(scalar(db, "SELECT state FROM strict_calls WHERE call_id='call-1'")).toBe('dispatched');
    const beforeRetry = scalar(db, 'SELECT total_changes()');
    expect(store.dispatchActor(write(1), 0, 'call-1')).toEqual(dispatched);
    expect(scalar(db, 'SELECT total_changes()')).toBe(beforeRetry);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(1);
    const done = store.actorSucceeded(write(2), 0, 'call-1', result, cost('c1', 0, 'call-1'), true);
    expect(done.transcript).toMatchObject({
      id: 'strict:call-1',
      sequence_number: 8,
      actor: 'lawyer',
      run_id: 'c1',
      phase_id: 'phase',
      turn_act: 'plea',
    });
    expect(new Date(done.transcript!.timestamp).toISOString()).toBe(done.transcript!.timestamp);
    expect(scalar(db, "SELECT cost_usd FROM cost_events WHERE id='call-1'")).toBe(0);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(2);
    expect(scalar(db, "SELECT state FROM strict_calls WHERE call_id='call-1'")).toBe('committed');
    const receipt = db
      .prepare(
        "SELECT payload_json, transcript_json, cost_event_id FROM strict_call_receipts WHERE call_id='call-1' AND operation='success'",
      )
      .get() as { payload_json: string; transcript_json: string; cost_event_id: string };
    expect(JSON.parse(receipt.payload_json)).toEqual({
      write: write(2),
      actorIndex: 0,
      callId: 'call-1',
      result,
      cost: cost('c1', 0, 'call-1'),
      costComplete: true,
    });
    expect(JSON.parse(receipt.transcript_json)).toEqual(done.transcript);
    expect(receipt.cost_event_id).toBe('call-1');
    expect(
      store.actorSucceeded(write(2), 0, 'call-1', result, cost('c1', 0, 'call-1'), true),
    ).toEqual(done);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(2);
  });
  it('keeps hidden results and sibling costs, and marks lower-bound failure uncertain', () => {
    const store = createStrictActors(db, validator);
    store.dispatchActor(write(1, 'c2'), 0, 'hidden');
    expect(
      store.actorSucceeded(write(2, 'c2'), 0, 'hidden', result, cost('c2', 2, 'hidden'), true)
        .transcript,
    ).toBeNull();
    store.dispatchActor(write(1), 0, 'failure');
    const cp = store.actorFailed(
      write(2),
      0,
      'failure',
      'Provider failed',
      cost('c1', 0.5, 'failure'),
    );
    expect(cp.openTurn?.actors[0].progress).toEqual({
      state: 'uncertain',
      callId: 'failure',
      error: 'Provider failed',
    });
    expect(scalar(db, 'SELECT SUM(cost_usd) FROM cost_events')).toBe(2.5);
    expect(scalar(db, 'SELECT COUNT(*) FROM transcripts')).toBe(0);
    expect(
      scalar(
        db,
        "SELECT transcript_json FROM strict_call_receipts WHERE call_id='hidden' AND operation='success'",
      ),
    ).toBe('null');
    expect(
      scalar(
        db,
        "SELECT operation FROM strict_call_receipts WHERE call_id='failure' AND operation='failure'",
      ),
    ).toBe('failure');
    expect(() => store.dispatchActor(write(3, 'c2'), 1, 'next')).toThrow();
  });
  it('records incomplete and null cost but blocks subsequent work', () => {
    const store = createStrictActors(db, validator);
    store.dispatchActor(write(1), 0, 'incomplete');
    store.actorSucceeded(write(2), 0, 'incomplete', result, null, false);
    expect(scalar(db, 'SELECT COUNT(*) FROM cost_events')).toBe(0);
    expect(() => store.dispatchActor(write(1, 'c2'), 0, 'next')).toThrow();
  });
  it('rolls back all partial writes including a transcript failure and a rejecting post-validator', () => {
    const store = createStrictActors(db, validator);
    store.dispatchActor(write(1), 0, 'call');
    db.exec(
      "CREATE TRIGGER fail_transcript BEFORE INSERT ON transcripts BEGIN SELECT RAISE(ABORT, 'stop'); END",
    );
    expect(() => store.actorSucceeded(write(2), 0, 'call', result, cost(), true)).toThrow();
    expect(scalar(db, 'SELECT COUNT(*) FROM cost_events')).toBe(0);
    expect(scalar(db, "SELECT state FROM strict_calls WHERE call_id='call'")).toBe('dispatched');
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(1);
    db.exec('DROP TRIGGER fail_transcript');
    db.exec(
      "CREATE TRIGGER fail_receipt BEFORE INSERT ON strict_call_receipts BEGIN SELECT RAISE(ABORT, 'stop receipt'); END",
    );
    expect(() => store.actorSucceeded(write(2), 0, 'call', result, cost(), true)).toThrow(
      'stop receipt',
    );
    expect(scalar(db, 'SELECT COUNT(*) FROM cost_events')).toBe(0);
    expect(scalar(db, 'SELECT COUNT(*) FROM transcripts')).toBe(0);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(1);
    db.exec('DROP TRIGGER fail_receipt');
    const rejecting = createStrictActors(db, {
      validate: ({ stage }) => {
        if (stage === 'after') throw new Error('secret');
        return true;
      },
    });
    expect(() => rejecting.actorSucceeded(write(2), 0, 'call', result, cost(), true)).toThrow(
      'validation failed',
    );
    expect(scalar(db, 'SELECT COUNT(*) FROM cost_events')).toBe(0);
    expect(scalar(db, 'SELECT COUNT(*) FROM transcripts')).toBe(0);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(1);
  });
  it('rolls back dispatch and failure when their receipt or post-validation fails', () => {
    const store = createStrictActors(db, validator);
    db.exec(
      "CREATE TRIGGER fail_receipt BEFORE INSERT ON strict_call_receipts BEGIN SELECT RAISE(ABORT, 'no receipt'); END",
    );
    expect(() => store.dispatchActor(write(1), 0, 'call')).toThrow(/no receipt/);
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(0);
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_call_receipts')).toBe(0);
    expect(scalar(db, "SELECT revision FROM strict_checkpoints WHERE child_id = 'c1'")).toBe(1);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(0);
    db.exec('DROP TRIGGER fail_receipt');
    const rejectDispatch = createStrictActors(db, {
      validate: ({ stage }) => {
        if (stage === 'after') throw new Error('secret');
        return true;
      },
    });
    expect(() => rejectDispatch.dispatchActor(write(1), 0, 'call')).toThrow(/validation failed/);
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(0);
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_call_receipts')).toBe(0);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(0);
    store.dispatchActor(write(1), 0, 'call');
    const before = db.prepare('SELECT * FROM strict_call_receipts').all();
    db.exec(
      "CREATE TRIGGER fail_receipt BEFORE INSERT ON strict_call_receipts BEGIN SELECT RAISE(ABORT, 'no receipt'); END",
    );
    expect(() => store.actorFailed(write(2), 0, 'call', 'failed', cost())).toThrow(/no receipt/);
    expect(db.prepare('SELECT * FROM strict_call_receipts').all()).toEqual(before);
    expect(scalar(db, 'SELECT COUNT(*) FROM cost_events')).toBe(0);
    expect(scalar(db, "SELECT state FROM strict_calls WHERE call_id = 'call'")).toBe('dispatched');
    expect(scalar(db, "SELECT revision FROM strict_checkpoints WHERE child_id = 'c1'")).toBe(2);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(1);
    db.exec('DROP TRIGGER fail_receipt');
    const rejecting = createStrictActors(db, {
      validate: ({ stage }) =>
        stage === 'after'
          ? (() => {
              throw new Error('secret');
            })()
          : true,
    });
    expect(() => rejecting.actorFailed(write(2), 0, 'call', 'failed', cost())).toThrow(
      /validation failed/,
    );
    expect(db.prepare('SELECT * FROM strict_call_receipts').all()).toEqual(before);
    expect(scalar(db, 'SELECT COUNT(*) FROM cost_events')).toBe(0);
    expect(scalar(db, "SELECT state FROM strict_calls WHERE call_id = 'call'")).toBe('dispatched');
    expect(scalar(db, "SELECT revision FROM strict_checkpoints WHERE child_id = 'c1'")).toBe(2);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(1);
  });
  it('rolls back settlement if call-state or checkpoint publication fails', () => {
    const store = createStrictActors(db, validator);
    store.dispatchActor(write(1), 0, 'call');
    for (const [name, sql] of [
      [
        'fail_state',
        "CREATE TRIGGER fail_state BEFORE UPDATE OF state ON strict_calls BEGIN SELECT RAISE(ABORT, 'stop'); END",
      ],
      [
        'fail_checkpoint',
        "CREATE TRIGGER fail_checkpoint BEFORE UPDATE ON strict_checkpoints BEGIN SELECT RAISE(ABORT, 'stop'); END",
      ],
    ]) {
      const before = db.prepare('SELECT * FROM strict_call_receipts').all();
      db.exec(sql);
      expect(() => store.actorSucceeded(write(2), 0, 'call', result, cost(), true)).toThrow(/stop/);
      expect(db.prepare('SELECT * FROM strict_call_receipts').all()).toEqual(before);
      expect(scalar(db, 'SELECT COUNT(*) FROM cost_events')).toBe(0);
      expect(scalar(db, 'SELECT COUNT(*) FROM transcripts')).toBe(0);
      expect(scalar(db, "SELECT state FROM strict_calls WHERE call_id = 'call'")).toBe(
        'dispatched',
      );
      expect(scalar(db, "SELECT revision FROM strict_checkpoints WHERE child_id = 'c1'")).toBe(2);
      expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(1);
      db.exec(`DROP TRIGGER ${name}`);
    }
  });
  it('rejects bad costs, invalid order, conflicts, stale revision, epoch and owner', () => {
    const store = createStrictActors(db, validator);
    expect(() => store.dispatchActor(write(1), 1, 'out-of-order')).toThrow();
    expect(() => store.dispatchActor(write(2), 0, 'stale')).toThrow();
    expect(() =>
      store.dispatchActor({ ...write(1), lease: { rootId: 'root', epoch: 2 } }, 0, 'epoch'),
    ).toThrow();
    db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid + 1);
    expect(() => store.dispatchActor(write(1), 0, 'owner')).toThrow();
    db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
    store.dispatchActor(write(1), 0, 'unique');
    expect(() => store.dispatchActor(write(1, 'c2'), 0, 'unique')).toThrow();
    for (const bad of [
      cost('c2', 0, 'unique'),
      { ...cost('c1', 0, 'unique'), costUsd: -1 },
      { ...cost('c1', 0, 'unique'), inputTokens: -1 },
      { ...cost('c1', 0, 'unique'), model: 'wrong' },
      cost('c1', 0, 'wrong-id'),
    ])
      expect(() => store.actorSucceeded(write(2), 0, 'unique', result, bad, true)).toThrow();
    expect(() => store.actorSucceeded(write(2), 0, 'unique', result, null, true)).toThrow();
    expect(scalar(db, 'SELECT COUNT(*) FROM cost_events')).toBe(0);
  });
  it('fails closed without a trusted validator, on corrupt hashes, or unrelated children', () => {
    expect(() => createStrictActors(db).dispatchActor(write(1), 0, 'x')).toThrow();
    const store = createStrictActors(db, validator);
    expect(() => store.dispatchActor(write(1, 'missing'), 0, 'x')).toThrow();
    const originalHash = scalar(db, 'SELECT snapshot_sha256 FROM strict_runs');
    db.prepare('UPDATE strict_runs SET snapshot_sha256 = ?').run('a'.repeat(64));
    expect(() => store.dispatchActor(write(1), 0, 'x')).toThrow();
    db.prepare('UPDATE strict_runs SET snapshot_sha256 = ?').run(originalHash);
    db.prepare("UPDATE strict_checkpoints SET checkpoint_sha256 = ? WHERE child_id = 'c2'").run(
      'a'.repeat(64),
    );
    expect(() => store.dispatchActor(write(1), 0, 'x')).toThrow();
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(0);
  });
  it('advances actors in their frozen order and never reuses a call cost identity', () => {
    const store = createStrictActors(db, validator);
    store.dispatchActor(write(1), 0, 'one');
    const first = store.actorSucceeded(write(2), 0, 'one', result, cost('c1', 1, 'one'), true);
    expect(first.transcript?.actor).toBe('lawyer');
    store.dispatchActor(write(3), 1, 'two');
    const second = store.actorSucceeded(write(4), 1, 'two', result, cost('c1', 2, 'two'), true);
    expect(second.transcript).toMatchObject({ actor: 'judge', sequence_number: 2 });
    expect(scalar(db, 'SELECT SUM(cost_usd) FROM cost_events')).toBe(3);
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_call_receipts')).toBe(4);
  });
  it('rejects silently ignored cost and call inserts instead of reporting success', () => {
    const store = createStrictActors(db, validator);
    db.exec(
      'CREATE TRIGGER ignore_call BEFORE INSERT ON strict_calls BEGIN SELECT RAISE(IGNORE); END',
    );
    expect(() => store.dispatchActor(write(1), 0, 'call')).toThrow('Call insert failed');
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(0);
    db.exec('DROP TRIGGER ignore_call');
    store.dispatchActor(write(1), 0, 'call');
    db.exec(
      'CREATE TRIGGER ignore_cost BEFORE INSERT ON cost_events BEGIN SELECT RAISE(IGNORE); END',
    );
    expect(() => store.actorSucceeded(write(2), 0, 'call', result, cost(), true)).toThrow(
      'Cost insert failed',
    );
    expect(scalar(db, "SELECT state FROM strict_calls WHERE call_id='call'")).toBe('dispatched');
    expect(scalar(db, 'SELECT COUNT(*) FROM transcripts')).toBe(0);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(1);
  });
  it('requires durable connection pragmas, and rejects a stopped root', () => {
    const store = createStrictActors(db, validator);
    db.pragma('synchronous = NORMAL');
    expect(() => store.dispatchActor(write(1), 0, 'x')).toThrow(/synchronous/);
    db.pragma('synchronous = FULL');
    db.pragma('foreign_keys = OFF');
    expect(() => store.dispatchActor(write(1), 0, 'x')).toThrow(/foreign_keys/);
    db.pragma('foreign_keys = ON');
    db.exec("UPDATE runs SET status = 'stopped' WHERE id = 'root'");
    expect(() => store.dispatchActor(write(1), 0, 'x')).toThrow(/lease/);
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(0);
  });
  it('persists exact canonical receipts and replays visible results across reopening', () => {
    let store = createStrictActors(db, validator);
    const dispatch = store.dispatchActor(write(1), 0, 'visible');
    const done = store.actorSucceeded(
      write(2),
      0,
      'visible',
      result,
      cost('c1', 0, 'visible'),
      true,
    );
    const rows = db
      .prepare('SELECT * FROM strict_call_receipts ORDER BY operation')
      .all() as Array<{
      operation: string;
      payload_json: string;
      payload_sha256: string;
      checkpoint_json: string;
      checkpoint_sha256: string;
      transcript_json: string;
      transcript_sha256: string;
      cost_timestamp_json: string;
      cost_timestamp_sha256: string;
    }>;
    expect(rows.map((r) => r.operation)).toEqual(['dispatch', 'success']);
    for (const r of rows) {
      expect(verifyCanonicalJson(r.payload_json, r.payload_sha256)).toBe(true);
      expect(verifyCanonicalJson(r.checkpoint_json, r.checkpoint_sha256)).toBe(true);
      expect(verifyCanonicalJson(r.transcript_json, r.transcript_sha256)).toBe(true);
      expect(verifyCanonicalJson(r.cost_timestamp_json, r.cost_timestamp_sha256)).toBe(true);
    }
    expect(JSON.parse(rows[0].checkpoint_json)).toEqual(dispatch);
    expect(JSON.parse(rows[1].checkpoint_json)).toEqual(done.checkpoint);
    expect(JSON.parse(rows[1].transcript_json)).toEqual(done.transcript);
    const retired = { ...done.checkpoint, revision: 4, openTurn: null };
    db.prepare(
      "UPDATE strict_checkpoints SET revision = 4, checkpoint_json = ?, checkpoint_sha256 = ? WHERE child_id = 'c1'",
    ).run(canonicalJson(retired), canonicalJsonSha256(retired));
    db.close();
    db = new Database(join(dir, 'test.sqlite'));
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    store = createStrictActors(db, validator);
    expect(store.dispatchActor(write(1), 0, 'visible')).toEqual(dispatch);
    expect(
      store.actorSucceeded(write(2), 0, 'visible', result, cost('c1', 0, 'visible'), true),
    ).toEqual(done);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(2);
    expect(scalar(db, 'SELECT COUNT(*) FROM transcripts')).toBe(1);
    expect(scalar(db, 'SELECT COUNT(*) FROM cost_events')).toBe(1);
    expect(() =>
      store.actorSucceeded(write(2), 0, 'visible', result, cost('c1', 1, 'visible'), true),
    ).toThrow(/conflict/);
    expect(() =>
      store.actorSucceeded(write(2), 1, 'visible', result, cost('c1', 0, 'visible'), true),
    ).toThrow(/conflict/);
    expect(() => store.dispatchActor(write(1, 'c2'), 0, 'visible')).toThrow(/conflict/);
    expect(() => createStrictActors(db).dispatchActor(write(1), 0, 'visible')).toThrow(
      /validator required/,
    );
  });
  it.each(['c1', 'c2'])(
    'retains exact actor receipts after real turn retirement for %s',
    (child) => {
      let actors = createStrictActors(db, validator);
      const firstDispatch = actors.dispatchActor(write(1, child), 0, 'first');
      const first = actors.actorSucceeded(
        write(2, child),
        0,
        'first',
        result,
        cost(child, 0, 'first'),
        true,
      );
      const secondDispatch = actors.dispatchActor(write(3, child), 1, 'second');
      const second = actors.actorSucceeded(
        write(4, child),
        1,
        'second',
        result,
        cost(child, 1, 'second'),
        true,
      );
      expect(first.transcript === null).toBe(child === 'c2');
      const retired = createStrictTurns(db, validator).checkpointTurn(
        write(5, child),
        first.checkpoint.machine,
      );
      expect(retired.openTurn).toBeNull();
      db.close();
      db = new Database(join(dir, 'test.sqlite'));
      db.pragma('foreign_keys = ON');
      db.pragma('synchronous = FULL');
      actors = createStrictActors(db, validator);
      const published = {
        calls: db.prepare('SELECT * FROM strict_calls ORDER BY call_id').all(),
        receipts: db
          .prepare('SELECT * FROM strict_call_receipts ORDER BY call_id, operation')
          .all(),
        costs: db.prepare('SELECT * FROM cost_events ORDER BY id').all(),
        transcripts: db.prepare('SELECT * FROM transcripts ORDER BY id').all(),
        checkpoints: db.prepare('SELECT * FROM strict_checkpoints ORDER BY child_id').all(),
        revision: scalar(db, 'SELECT protocol_revision FROM strict_runs'),
      };
      const changes = scalar(db, 'SELECT total_changes()');
      expect(actors.dispatchActor(write(1, child), 0, 'first')).toEqual(firstDispatch);
      expect(
        actors.actorSucceeded(write(2, child), 0, 'first', result, cost(child, 0, 'first'), true),
      ).toEqual(first);
      expect(actors.dispatchActor(write(3, child), 1, 'second')).toEqual(secondDispatch);
      expect(
        actors.actorSucceeded(write(4, child), 1, 'second', result, cost(child, 1, 'second'), true),
      ).toEqual(second);
      for (const retry of [
        () => actors.dispatchActor(write(2, child), 0, 'first'),
        () => actors.dispatchActor(write(1, child), 1, 'first'),
        () =>
          actors.actorSucceeded(
            write(2, child),
            0,
            'first',
            { ...result, content: 'changed' },
            cost(child, 0, 'first'),
            true,
          ),
        () =>
          actors.actorSucceeded(write(2, child), 0, 'first', result, cost(child, 1, 'first'), true),
        () =>
          actors.actorSucceeded(
            write(2, child),
            0,
            'first',
            result,
            cost(child, 0, 'first'),
            false,
          ),
        () => actors.actorFailed(write(2, child), 0, 'first', 'failed', null),
        () => actors.dispatchActor(write(1, child === 'c1' ? 'c2' : 'c1'), 0, 'first'),
      ])
        expect(retry).toThrow();
      const validationCalls: Array<{ inTransaction: boolean; stage: string; replay: boolean }> = [];
      const rejecting = createStrictActors(db, {
        validate: ({ db: transactionDb, stage, transition }) => {
          validationCalls.push({
            inTransaction: transactionDb.inTransaction,
            stage,
            replay:
              typeof transition === 'object' &&
              transition !== null &&
              'replay' in transition &&
              transition.replay === true,
          });
          throw new Error('private');
        },
      });
      expect(() => rejecting.dispatchActor(write(1, child), 0, 'first')).toThrow(
        /validation failed/,
      );
      expect(validationCalls).toEqual([{ inTransaction: true, stage: 'after', replay: true }]);
      expect(scalar(db, 'SELECT total_changes()')).toBe(changes);
      expect({
        calls: db.prepare('SELECT * FROM strict_calls ORDER BY call_id').all(),
        receipts: db
          .prepare('SELECT * FROM strict_call_receipts ORDER BY call_id, operation')
          .all(),
        costs: db.prepare('SELECT * FROM cost_events ORDER BY id').all(),
        transcripts: db.prepare('SELECT * FROM transcripts ORDER BY id').all(),
        checkpoints: db.prepare('SELECT * FROM strict_checkpoints ORDER BY child_id').all(),
        revision: scalar(db, 'SELECT protocol_revision FROM strict_runs'),
      }).toEqual(published);
      db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid + 1);
      expect(() => actors.dispatchActor(write(1, child), 0, 'first')).toThrow(/lease/);
      expect(() =>
        actors.actorSucceeded(write(2, child), 0, 'first', result, cost(child, 0, 'first'), true),
      ).toThrow(/lease/);
      db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
      db.exec(
        "UPDATE strict_attempts SET state = 'drained', ended_at = 'end' WHERE root_id = 'root'",
      );
      db.prepare("INSERT INTO strict_attempts VALUES ('root', 2, ?, 'active', 'start2', NULL)").run(
        process.pid,
      );
      expect(() => actors.dispatchActor(write(1, child), 0, 'first')).toThrow(/lease/);
      expect(() =>
        actors.dispatchActor(
          { ...write(1, child), lease: { rootId: 'root', epoch: 2 } },
          0,
          'first',
        ),
      ).toThrow(/conflict/);
    },
  );
  it('refuses a dispatch replay when its unsettled checkpoint was altered, retired or advanced', () => {
    const actors = createStrictActors(db, validator);
    const dispatched = actors.dispatchActor(write(1), 0, 'unsettled');
    for (const corrupt of [
      { ...dispatched, machine: { ...dispatched.machine, turnsTaken: 999 } },
      { ...dispatched, revision: 3 },
      { ...dispatched, revision: 3, openTurn: null },
    ]) {
      db.prepare(
        "UPDATE strict_checkpoints SET revision = ?, checkpoint_json = ?, checkpoint_sha256 = ? WHERE child_id = 'c1'",
      ).run(corrupt.revision, canonicalJson(corrupt), canonicalJsonSha256(corrupt));
      const changes = scalar(db, 'SELECT total_changes()');
      expect(() => actors.dispatchActor(write(1), 0, 'unsettled')).toThrow(
        /dispatched call publication|Actor checkpoint differs from receipt/,
      );
      expect(scalar(db, 'SELECT total_changes()')).toBe(changes);
      expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(1);
    }
  });
  it('refuses settlement or replay without the original dispatch receipt', () => {
    const store = createStrictActors(db, validator);
    store.dispatchActor(write(1), 0, 'call');
    db.exec('DROP TRIGGER strict_receipts_no_delete');
    db.exec("DELETE FROM strict_call_receipts WHERE call_id = 'call'");
    expect(() => store.dispatchActor(write(1), 0, 'call')).toThrow();
    expect(() => store.actorSucceeded(write(2), 0, 'call', result, cost(), true)).toThrow(
      /related actor receipt/,
    );
    expect(() => store.actorFailed(write(2), 0, 'call', 'failed', cost())).toThrow(
      /related actor receipt/,
    );
    expect(scalar(db, 'SELECT COUNT(*) FROM cost_events')).toBe(0);
    expect(scalar(db, 'SELECT COUNT(*) FROM transcripts')).toBe(0);
    expect(scalar(db, "SELECT state FROM strict_calls WHERE call_id = 'call'")).toBe('dispatched');
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(1);
  });
  it('fails replay closed on damaged publication, call state and current history', () => {
    const store = createStrictActors(db, validator);
    store.dispatchActor(write(1), 0, 'call');
    const done = store.actorSucceeded(write(2), 0, 'call', result, cost(), true);
    const retry = () => store.actorSucceeded(write(2), 0, 'call', result, cost(), true);
    const dispatchRetry = () => store.dispatchActor(write(1), 0, 'call');
    db.exec("UPDATE cost_events SET cost_usd = 7 WHERE id = 'call'");
    expect(retry).toThrow(/cost publication/);
    expect(dispatchRetry).toThrow(/cost publication/);
    db.exec("UPDATE cost_events SET cost_usd = 0 WHERE id = 'call'");
    const originalTimestamp = scalar(db, "SELECT timestamp FROM cost_events WHERE id = 'call'");
    db.exec("UPDATE cost_events SET timestamp = 'different' WHERE id = 'call'");
    expect(retry).toThrow(/cost publication/);
    db.prepare("UPDATE cost_events SET timestamp = ? WHERE id = 'call'").run(originalTimestamp);
    db.exec("UPDATE transcripts SET content = 'changed' WHERE id = 'strict:call'");
    expect(retry).toThrow(/transcript publication/);
    expect(dispatchRetry).toThrow(/transcript publication/);
    db.prepare("UPDATE transcripts SET content = ? WHERE id = 'strict:call'").run(result.content);
    db.exec('DROP TRIGGER strict_calls_state_forward');
    db.exec("UPDATE strict_calls SET state = 'uncertain' WHERE call_id = 'call'");
    expect(retry).toThrow(/call state/);
    expect(dispatchRetry).toThrow(/related actor receipt/);
    db.exec("UPDATE strict_calls SET state = 'committed' WHERE call_id = 'call'");
    db.prepare("UPDATE strict_checkpoints SET checkpoint_sha256 = ? WHERE child_id = 'c2'").run(
      'a'.repeat(64),
    );
    expect(retry).toThrow(/checkpoint/);
    const sibling = checkpoint('c2', false);
    db.prepare("UPDATE strict_checkpoints SET checkpoint_sha256 = ? WHERE child_id = 'c2'").run(
      canonicalJsonSha256(sibling),
    );
    const checking = createStrictActors(db, {
      validate: ({ stage, transition }) => {
        if (
          stage === 'after' &&
          typeof transition === 'object' &&
          transition !== null &&
          'replay' in transition
        )
          throw new Error('bad history');
        return true;
      },
    });
    expect(() => checking.actorSucceeded(write(2), 0, 'call', result, cost(), true)).toThrow(
      /validation failed/,
    );
    expect(retry()).toEqual(done);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(2);
  });
  it('rejects every corrupt receipt digest before replay', () => {
    const store = createStrictActors(db, validator);
    store.dispatchActor(write(1), 0, 'call');
    store.actorSucceeded(write(2), 0, 'call', result, cost(), true);
    db.exec('DROP TRIGGER strict_receipts_no_update');
    for (const column of [
      'payload_sha256',
      'checkpoint_sha256',
      'transcript_sha256',
      'cost_timestamp_sha256',
    ]) {
      const original = scalar(
        db,
        `SELECT ${column} FROM strict_call_receipts WHERE call_id = 'call' AND operation = 'success'`,
      );
      db.prepare(
        `UPDATE strict_call_receipts SET ${column} = ? WHERE call_id = 'call' AND operation = 'success'`,
      ).run('a'.repeat(64));
      expect(() => store.actorSucceeded(write(2), 0, 'call', result, cost(), true)).toThrow(
        /Invalid strict actor receipt/,
      );
      db.prepare(
        `UPDATE strict_call_receipts SET ${column} = ? WHERE call_id = 'call' AND operation = 'success'`,
      ).run(original);
    }
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(2);
  });
  it('rejects corrupt receipts and never reuses an actor key', () => {
    const store = createStrictActors(db, validator);
    store.dispatchActor(write(1), 0, 'original');
    const done = store.actorSucceeded(
      write(2),
      0,
      'original',
      result,
      cost('c1', 0, 'original'),
      true,
    );
    const reused = { ...checkpoint('c1'), revision: 4 };
    db.prepare(
      "UPDATE strict_checkpoints SET revision = 4, checkpoint_json = ?, checkpoint_sha256 = ? WHERE child_id = 'c1'",
    ).run(canonicalJson(reused), canonicalJsonSha256(reused));
    expect(() => store.dispatchActor(write(4), 0, 'different')).toThrow(/identity already exists/);
    expect(scalar(db, 'SELECT COUNT(*) FROM strict_calls')).toBe(1);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(2);
    db.exec('DROP TRIGGER strict_receipts_no_update');
    db.prepare(
      "UPDATE strict_call_receipts SET checkpoint_sha256 = ? WHERE call_id = 'original' AND operation = 'success'",
    ).run('a'.repeat(64));
    expect(() =>
      store.actorSucceeded(write(2), 0, 'original', result, cost('c1', 0, 'original'), true),
    ).toThrow(/Invalid strict actor receipt/);
    expect(done.transcript?.content).toBe('answer');
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(2);
  });
  it('replays original results after an open turn is removed without any database write', () => {
    const store = createStrictActors(db, validator);
    const dispatched = store.dispatchActor(write(1, 'c2'), 0, 'hidden');
    const done = store.actorSucceeded(
      write(2, 'c2'),
      0,
      'hidden',
      result,
      cost('c2', 0, 'hidden'),
      true,
    );
    const removed = { ...done.checkpoint, revision: 4, openTurn: null };
    db.prepare(
      "UPDATE strict_checkpoints SET revision = 4, checkpoint_json = ?, checkpoint_sha256 = ? WHERE child_id = 'c2'",
    ).run(canonicalJson(removed), canonicalJsonSha256(removed));
    const failureDispatch = store.dispatchActor(write(1), 0, 'failed');
    const failed = store.actorFailed(
      write(2),
      0,
      'failed',
      'Provider failed',
      cost('c1', 0, 'failed'),
    );
    const removedFailure = { ...failed, revision: 4, openTurn: null };
    db.prepare(
      "UPDATE strict_checkpoints SET revision = 4, checkpoint_json = ?, checkpoint_sha256 = ? WHERE child_id = 'c1'",
    ).run(canonicalJson(removedFailure), canonicalJsonSha256(removedFailure));
    const before = scalar(db, 'SELECT total_changes()');
    const revision = scalar(db, 'SELECT protocol_revision FROM strict_runs');
    expect(store.dispatchActor(write(1, 'c2'), 0, 'hidden')).toEqual(dispatched);
    expect(
      store.actorSucceeded(write(2, 'c2'), 0, 'hidden', result, cost('c2', 0, 'hidden'), true),
    ).toEqual(done);
    expect(store.dispatchActor(write(1), 0, 'failed')).toEqual(failureDispatch);
    expect(
      store.actorFailed(write(2), 0, 'failed', 'Provider failed', cost('c1', 0, 'failed')),
    ).toEqual(failed);
    expect(scalar(db, 'SELECT total_changes()')).toBe(before);
    expect(scalar(db, 'SELECT protocol_revision FROM strict_runs')).toBe(revision);
    expect(() => store.dispatchActor(write(4, 'c2'), 0, 'hidden')).toThrow();
    expect(() =>
      store.actorSucceeded(
        write(2, 'c2'),
        0,
        'hidden',
        { ...result, content: 'different' },
        cost('c2', 0, 'hidden'),
        true,
      ),
    ).toThrow(/conflict/);
    expect(() =>
      store.actorFailed(write(2), 0, 'failed', 'different', cost('c1', 0, 'failed')),
    ).toThrow(/conflict/);
    expect(() => store.actorFailed(write(2), 0, 'hidden', 'different', null)).toThrow();
    db.exec(
      "UPDATE strict_attempts SET state = 'drained', ended_at = 'end' WHERE root_id = 'root'",
    );
    db.prepare("INSERT INTO strict_attempts VALUES ('root', 2, ?, 'active', 'start2', NULL)").run(
      process.pid,
    );
    for (const retry of [
      () => store.dispatchActor(write(1, 'c2'), 0, 'hidden'),
      () =>
        store.actorSucceeded(write(2, 'c2'), 0, 'hidden', result, cost('c2', 0, 'hidden'), true),
      () => store.actorFailed(write(2), 0, 'failed', 'Provider failed', cost('c1', 0, 'failed')),
    ])
      expect(retry).toThrow(/lease/);
    expect(() =>
      store.dispatchActor({ ...write(1, 'c2'), lease: { rootId: 'root', epoch: 2 } }, 0, 'hidden'),
    ).toThrow(/conflict/);
    expect(scalar(db, 'SELECT COUNT(*) FROM cost_events')).toBe(2);
  });
});
