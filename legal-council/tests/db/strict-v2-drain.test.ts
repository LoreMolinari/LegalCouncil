import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain, type StrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { appendStrictV2Event } from '../../src/db/strict-v2-journal.js';
import { strictV2Fixture } from './strict-v2-fixture.js';

let db: Database.Database;
afterEach(() => db?.close());

function fixture(): StrictV2Drain {
  db = strictV2Fixture();
  db.prepare(
    "UPDATE runs SET status = 'running', owner_pid = ?, cost_cap_usd = 10 WHERE id = 'root'",
  ).run(process.pid);
  return {
    rootId: 'root',
    generation: 1,
    workerPid: process.pid,
    processIdentity: 'identity',
    handshakeNonceId: 'nonce',
    transportDrained: true,
  };
}

function evidence(): unknown {
  return [
    'strict_v2_roots',
    'strict_v2_attempts',
    'strict_v2_journal',
    'strict_v2_operation_receipts',
    'runs',
  ].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

describe('strict v2 drain publication', () => {
  it('atomically records the caller confirmation and fences the attempt without settling', () => {
    const input = fixture();
    db.exec(`CREATE TEMP TABLE transitions (state TEXT);
      CREATE TEMP TRIGGER capture_drain AFTER UPDATE OF state ON main.strict_v2_attempts
      BEGIN INSERT INTO transitions VALUES (NEW.state); END;`);
    const runBefore = db.prepare("SELECT * FROM runs WHERE id = 'root'").get();
    publishStrictV2Drain(db, input);
    expect(db.prepare('SELECT state FROM transitions').all()).toEqual([
      { state: 'draining' },
      { state: 'drained' },
    ]);
    const attempt = db.prepare('SELECT state, ended_at FROM strict_v2_attempts').get();
    expect(attempt).toEqual({ state: 'drained', ended_at: expect.any(String) });
    const journal = db.prepare('SELECT * FROM strict_v2_journal').get() as {
      operation_id: string;
      operation_type: string;
      root_revision: number;
      arguments_bytes: Buffer;
      created_at: string;
    };
    expect(journal.operation_type).toBe('drain');
    expect(journal.root_revision).toBe(1);
    expect(journal.created_at).toBe((attempt as { ended_at: string }).ended_at);
    expect(JSON.parse(journal.arguments_bytes.toString())).toMatchObject({
      rootId: input.rootId,
      generation: input.generation,
      workerPid: input.workerPid,
      processIdentity: input.processIdentity,
      handshakeNonceId: input.handshakeNonceId,
      arguments: { state: 'drained' },
    });
    expect(db.prepare('SELECT operation_id, kind FROM strict_v2_operation_receipts').get()).toEqual(
      {
        operation_id: journal.operation_id,
        kind: 'drain',
      },
    );
    expect(db.prepare('SELECT root_revision FROM strict_v2_roots').get()).toEqual({
      root_revision: 1,
    });
    expect(db.prepare("SELECT * FROM runs WHERE id = 'root'").get()).toEqual(runBefore);
    const before = evidence();
    expect(() => publishStrictV2Drain(db, input)).toThrow();
    expect(evidence()).toEqual(before);
  });

  it.each([
    ['root', { rootId: 'missing' }],
    ['generation', { generation: 2 }],
    ['PID', { workerPid: process.pid + 1 }],
    ['identity', { processIdentity: 'other' }],
    ['nonce', { handshakeNonceId: 'other' }],
    ['confirmation', { transportDrained: false }],
    ['missing confirmation', { transportDrained: undefined }],
  ])('rejects a mismatched %s without changes', (_name, change) => {
    const input = fixture();
    const before = evidence();
    expect(() => publishStrictV2Drain(db, { ...input, ...change } as StrictV2Drain)).toThrow();
    expect(evidence()).toEqual(before);
  });

  it.each(['draining', 'drained', 'orphaned'])('rejects the %s state', (state) => {
    const input = fixture();
    if (state === 'drained') db.prepare("UPDATE strict_v2_attempts SET state = 'draining'").run();
    db.prepare('UPDATE strict_v2_attempts SET state = ?, ended_at = ?').run(
      state,
      state === 'draining' ? null : 'ended',
    );
    const before = evidence();
    expect(() => publishStrictV2Drain(db, input)).toThrow();
    expect(evidence()).toEqual(before);
  });

  it('rejects unknown persisted state', () => {
    const input = fixture();
    db.exec(`DROP TRIGGER strict_v2_attempt_identity_immutable;
      PRAGMA ignore_check_constraints = ON;
      UPDATE strict_v2_attempts SET state = 'unknown';
      PRAGMA ignore_check_constraints = OFF;`);
    const before = evidence();
    expect(() => publishStrictV2Drain(db, input)).toThrow();
    expect(evidence()).toEqual(before);
  });

  it('rejects a stale generation even when its attempt identity matches', () => {
    const input = fixture();
    db.prepare('UPDATE strict_v2_roots SET active_generation = 2').run();
    const before = evidence();
    expect(() => publishStrictV2Drain(db, input)).toThrow();
    expect(evidence()).toEqual(before);
  });

  it('rejects another recorded worker PID even if the caller supplies it', () => {
    const input = fixture();
    db.exec('DROP TRIGGER strict_v2_attempt_identity_immutable');
    db.prepare('UPDATE strict_v2_attempts SET worker_pid = ?').run(process.pid + 1);
    const before = evidence();
    expect(() => publishStrictV2Drain(db, { ...input, workerPid: process.pid + 1 })).toThrow();
    expect(evidence()).toEqual(before);
  });

  it.each([
    ['non-running root', "UPDATE runs SET status = 'errored' WHERE id = 'root'"],
    ['different owner', "UPDATE runs SET owner_pid = NULL WHERE id = 'root'"],
    ['different cap', "UPDATE runs SET cost_cap_usd = 9 WHERE id = 'root'"],
    ['zero cap', "UPDATE runs SET cost_cap_usd = 0 WHERE id = 'root'"],
    ['child instead of root', "UPDATE runs SET parent_run_id = 'child' WHERE id = 'root'"],
  ])('rejects a %s without publishing a drain', (_name, sql) => {
    const input = fixture();
    db.exec(sql);
    const before = evidence();
    expect(() => publishStrictV2Drain(db, input)).toThrow(/reservation mismatch/);
    expect(evidence()).toEqual(before);
  });

  it('rejects an unprepared writer without changes', () => {
    const input = fixture();
    db.pragma('foreign_keys = OFF');
    const before = evidence();
    expect(() => publishStrictV2Drain(db, input)).toThrow(/writer requires/);
    expect(evidence()).toEqual(before);
  });

  it('rejects nesting in both ordinary and strict transactions', () => {
    const input = fixture();
    const before = evidence();
    db.transaction(() => expect(() => publishStrictV2Drain(db, input)).toThrow(/nest/))();
    strictV2Write(db, () => expect(() => publishStrictV2Drain(db, input)).toThrow(/nest/));
    expect(evidence()).toEqual(before);
  });

  it.each(['draining', 'drained'])(
    'rolls back journal and both transitions on %s failure',
    (state) => {
      const input = fixture();
      db.exec(`CREATE TEMP TRIGGER reject_transition BEFORE UPDATE ON main.strict_v2_attempts
      WHEN NEW.state = '${state}' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
      const before = evidence();
      expect(() => publishStrictV2Drain(db, input)).toThrow(/injected failure/);
      expect(evidence()).toEqual(before);
    },
  );

  it('rolls back a journal insertion failure before any attempt transition', () => {
    const input = fixture();
    db.exec(`CREATE TEMP TRIGGER reject_receipt BEFORE INSERT ON main.strict_v2_operation_receipts
      BEGIN SELECT RAISE(ABORT, 'receipt failure'); END;`);
    const before = evidence();
    expect(() => publishStrictV2Drain(db, input)).toThrow(/receipt failure/);
    expect(evidence()).toEqual(before);
  });

  it.each([1, 2])('rolls back when ownership check %s fails under the write lock', (failure) => {
    const input = fixture();
    const before = evidence();
    let checks = 0;
    expect(() =>
      publishStrictV2Drain(db, input, () => {
        expect(db.inTransaction).toBe(true);
        checks += 1;
        if (checks === failure) throw new Error('ownership lost');
      }),
    ).toThrow('ownership lost');
    expect(checks).toBe(failure);
    expect(evidence()).toEqual(before);
  });

  it('checks ownership before and after publishing while retaining the reservation', () => {
    const input = fixture();
    const runBefore = db.prepare("SELECT * FROM runs WHERE id = 'root'").get();
    const states: unknown[] = [];
    publishStrictV2Drain(db, input, () => {
      expect(db.inTransaction).toBe(true);
      states.push(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get());
    });
    expect(states).toEqual(['active', 'drained']);
    expect(db.prepare("SELECT * FROM runs WHERE id = 'root'").get()).toEqual(runBefore);
  });

  it('rejects an existing matching operation even if the attempt is active', () => {
    const input = fixture();
    strictV2Write(db, () =>
      appendStrictV2Event(
        db,
        {
          ...input,
          operationId: `drain-v2:${canonicalJsonSha256([input.rootId, input.generation])}`,
          kind: 'drain',
          arguments: { state: 'drained' },
          createdAt: 'now',
        },
        null,
      ),
    );
    const before = evidence();
    expect(() => publishStrictV2Drain(db, input)).toThrow(/replay/);
    expect(evidence()).toEqual(before);
  });
});
