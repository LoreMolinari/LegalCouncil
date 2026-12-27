import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { applyStrictSchemaV1 } from '../../src/db/strict-schema.js';
import {
  assertStrictWritePragmas,
  canonicalJson,
  canonicalJsonSha256,
  verifyCanonicalJson,
  withStrictWrite,
  type StrictChildFence,
  type StrictLeaseFence,
  type StrictWriteContext,
} from '../../src/db/strict-integrity.js';

const lease: StrictLeaseFence = { rootId: 'r1', epoch: 1, ownerPid: 100 };
const child: StrictChildFence = { childId: 'c1', expectedRevision: 1 };
const checkpoint = { version: 1, childId: 'c1', revision: 1, data: { z: 'è', a: 1 } };

function seed(db: Database.Database): void {
  db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date) VALUES
    ('case1', 'civil', 'attore', '2025-01-01'), ('case2', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, parent_run_id, status, owner_pid) VALUES
    ('r1', 'case1', NULL, 'running', 100), ('r2', 'case1', NULL, 'running', 200),
    ('c1', 'case1', 'r1', 'running', NULL), ('c2', 'case1', 'r2', 'running', NULL),
    ('cross', 'case2', 'r1', 'running', NULL);
  `);
  const root = db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)');
  root.run('r1', '{}', canonicalJsonSha256({}));
  root.run('r2', '{}', canonicalJsonSha256({}));
  db.exec(`INSERT INTO strict_attempts VALUES
    ('r1', 1, 100, 'active', 'start', NULL), ('r2', 1, 200, 'active', 'start', NULL)`);
  db.prepare('INSERT INTO strict_checkpoints VALUES (?, ?, 1, 1, ?, ?)').run(
    'c1',
    'r1',
    canonicalJson(checkpoint),
    canonicalJsonSha256(checkpoint),
  );
}

function revision(db: Database.Database): unknown {
  return db.prepare("SELECT protocol_revision FROM strict_runs WHERE root_id = 'r1'").pluck().get();
}

describe('canonical JSON integrity', () => {
  it('sorts recursively, including integer keys, and hashes UTF-8; negative zero is 0', () => {
    const value = { z: -0, nested: { '2': 'é', '10': '🙂', a: true }, a: [3, null] };
    const text = '{"a":[3,null],"nested":{"10":"🙂","2":"é","a":true},"z":0}';
    expect(canonicalJson(value)).toBe(text);
    expect(canonicalJsonSha256(value)).toBe(
      createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex'),
    );
    expect(verifyCanonicalJson(text, canonicalJsonSha256(value))).toBe(true);
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(
      canonicalJson({ a: { c: 3, d: 2 }, b: 1 }),
    );
  });

  it('rejects non-JSON data, cycles, hidden properties, accessors and sparse or extended arrays', () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const sparse = Array(1) as unknown[];
    const extended = Object.assign([1], { extra: 1 });
    const hidden = Object.defineProperty({}, 'x', { value: 1 });
    const accessor = Object.defineProperty({}, 'x', { enumerable: true, get: () => 1 });
    for (const value of [
      undefined,
      NaN,
      Infinity,
      -Infinity,
      1n,
      () => 1,
      Symbol(),
      new Date(),
      new Number(1),
      cyclic,
      sparse,
      extended,
      hidden,
      accessor,
      { x: undefined },
      { [Symbol()]: 1 },
    ]) {
      expect(() => canonicalJson(value)).toThrow();
    }
    const shared = { a: 1 };
    expect(canonicalJson([shared, shared])).toBe('[{"a":1},{"a":1}]');
    expect(canonicalJson(Object.assign(Object.create(null) as object, { x: 1 }))).toBe('{"x":1}');
  });

  it('rejects malformed hashes, tampering, noncanonical and malformed JSON', () => {
    const hash = canonicalJsonSha256({ a: 1, b: 2 });
    for (const digest of [
      '',
      'a'.repeat(63),
      'g'.repeat(64),
      hash.toUpperCase(),
      `${hash}\0`,
      null,
    ]) {
      expect(verifyCanonicalJson('{"a":1,"b":2}', digest)).toBe(false);
    }
    for (const text of [
      '{',
      '{"b":2,"a":1}',
      '{ "a":1,"b":2}',
      '{"a":1,"a":1}',
      '{"a":2,"b":2}',
      '-0',
    ]) {
      expect(verifyCanonicalJson(text, hash)).toBe(false);
    }
    const noncanonical = '{"b":2,"a":1}';
    const matchingRawHash = createHash('sha256').update(noncanonical).digest('hex');
    expect(verifyCanonicalJson(noncanonical, matchingRawHash)).toBe(false);
  });
});

describe('isolated strict write fences', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    applyMigrations(db);
    db.transaction(() => applyStrictSchemaV1(db))();
    seed(db);
  });
  afterEach(() => db.close());

  it('fences a child and increments the root revision in the same atomic transaction', () => {
    const result = withStrictWrite(db, lease, (ctx) => {
      expect(db.inTransaction).toBe(true);
      expect(ctx.fenceChild(child)).toEqual(checkpoint);
      db.prepare("UPDATE runs SET heartbeat_at = 'updated' WHERE id = 'r1'").run();
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(revision(db)).toBe(1);
    expect(db.prepare("SELECT heartbeat_at FROM runs WHERE id = 'r1'").pluck().get()).toBe(
      'updated',
    );
    expect(() =>
      withStrictWrite(db, lease, () => {
        db.exec("UPDATE runs SET heartbeat_at = 'rollback' WHERE id = 'r1'");
        throw new Error('fail');
      }),
    ).toThrow('fail');
    expect(revision(db)).toBe(1);
    expect(db.prepare("SELECT heartbeat_at FROM runs WHERE id = 'r1'").pluck().get()).toBe(
      'updated',
    );
  });

  it('rejects stale epochs, unknown or mismatched PIDs, non-root and non-running leases', () => {
    for (const bad of [
      { ...lease, epoch: 2 },
      { ...lease, epoch: 0 },
      { ...lease, epoch: 1.5 },
      { ...lease, ownerPid: 200 },
      { ...lease, ownerPid: 0 },
      { ...lease, ownerPid: NaN },
      { ...lease, rootId: '' },
      { ...lease, rootId: 'missing' },
    ]) {
      expect(() => withStrictWrite(db, bad, () => {})).toThrow();
    }
    db.exec("UPDATE runs SET owner_pid = NULL WHERE id = 'r1'");
    expect(() => withStrictWrite(db, lease, () => {})).toThrow();
    db.exec("UPDATE runs SET owner_pid = 200 WHERE id = 'r1'");
    expect(() => withStrictWrite(db, lease, () => {})).toThrow();
    db.exec("UPDATE runs SET owner_pid = 100, status = 'stopped' WHERE id = 'r1'");
    expect(() => withStrictWrite(db, lease, () => {})).toThrow();
    db.exec("UPDATE runs SET status = 'running', parent_run_id = 'r2' WHERE id = 'r1'");
    expect(() => withStrictWrite(db, lease, () => {})).toThrow();
    db.exec(
      "UPDATE runs SET parent_run_id = NULL WHERE id = 'r1'; UPDATE strict_attempts SET state = 'drained', ended_at = 'end' WHERE root_id = 'r1'",
    );
    expect(() => withStrictWrite(db, lease, () => {})).toThrow();
    db.exec("INSERT INTO strict_attempts VALUES ('r1', 2, 100, 'active', 'start', NULL)");
    expect(() => withStrictWrite(db, lease, () => {})).toThrow();
    expect(() => withStrictWrite(db, { ...lease, epoch: 2 }, () => {})).not.toThrow();
    expect(revision(db)).toBe(1);
  });

  it('rejects stale or corrupt checkpoints, wrong payload identity, and mixed hierarchy', () => {
    const fence = (c = child) => withStrictWrite(db, lease, (ctx) => ctx.fenceChild(c));
    expect(() => fence({ ...child, expectedRevision: 2 })).toThrow();
    expect(() => fence({ ...child, expectedRevision: 0 })).toThrow();
    expect(() => fence({ childId: 'r1', expectedRevision: 1 })).toThrow();
    const insert = db.prepare('INSERT INTO strict_checkpoints VALUES (?, ?, 1, 1, ?, ?)');
    const cp2 = { ...checkpoint, childId: 'c2' };
    insert.run('c2', 'r1', canonicalJson(cp2), canonicalJsonSha256(cp2));
    expect(() => fence({ childId: 'c2', expectedRevision: 1 })).toThrow();
    const cross = { ...checkpoint, childId: 'cross' };
    insert.run('cross', 'r1', canonicalJson(cross), canonicalJsonSha256(cross));
    expect(() => fence({ childId: 'cross', expectedRevision: 1 })).toThrow();
    db.prepare("UPDATE strict_checkpoints SET checkpoint_sha256 = ? WHERE child_id = 'c1'").run(
      'a'.repeat(64),
    );
    expect(() => fence()).toThrow();
    const wrong = { ...checkpoint, revision: 2 };
    db.prepare(
      "UPDATE strict_checkpoints SET checkpoint_json = ?, checkpoint_sha256 = ? WHERE child_id = 'c1'",
    ).run(canonicalJson(wrong), canonicalJsonSha256(wrong));
    expect(() => fence()).toThrow(/identity/);
    const noncanonical = '{"version":1,"revision":1,"childId":"c1"}';
    db.prepare(
      "UPDATE strict_checkpoints SET checkpoint_json = ?, checkpoint_sha256 = ? WHERE child_id = 'c1'",
    ).run(noncanonical, createHash('sha256').update(noncanonical).digest('hex'));
    expect(() => fence()).toThrow();
    db.pragma('ignore_check_constraints = ON');
    db.exec("UPDATE strict_checkpoints SET checkpoint_sha256 = 'bad' WHERE child_id = 'c1'");
    expect(() => fence()).toThrow();
    expect(revision(db)).toBe(0);
  });

  it('refuses NORMAL, disabled foreign keys, nested immediate and deferred transactions', () => {
    db.pragma('synchronous = NORMAL');
    expect(() => withStrictWrite(db, lease, () => {})).toThrow(/synchronous FULL/);
    db.pragma('synchronous = FULL');
    db.pragma('foreign_keys = OFF');
    expect(() => assertStrictWritePragmas(db)).toThrow(/foreign_keys/);
    expect(() => withStrictWrite(db, lease, () => {})).toThrow(/foreign_keys/);
    db.pragma('foreign_keys = ON');
    for (const mode of ['DEFERRED', 'IMMEDIATE']) {
      db.exec(`BEGIN ${mode}`);
      expect(() => withStrictWrite(db, lease, () => {})).toThrow(/nest/);
      db.exec('ROLLBACK');
    }
    expect(revision(db)).toBe(0);
  });

  it('holds an immediate writer lock across the fence and mutation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-integrity-'));
    const path = join(dir, 'test.sqlite');
    const writer = new Database(path);
    const rival = new Database(path, { timeout: 0 });
    try {
      writer.pragma('foreign_keys = ON');
      writer.pragma('synchronous = FULL');
      applyMigrations(writer);
      writer.transaction(() => applyStrictSchemaV1(writer))();
      seed(writer);
      withStrictWrite(writer, lease, (ctx) => {
        expect(ctx.fenceChild(child)).toEqual(checkpoint);
        expect(() => rival.exec('BEGIN IMMEDIATE')).toThrow(/locked/);
        writer.exec("UPDATE runs SET heartbeat_at = 'locked' WHERE id = 'r1'");
      });
      expect(revision(writer)).toBe(1);
      rival.exec('BEGIN IMMEDIATE; ROLLBACK');
    } finally {
      rival.close();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('invalidates retained contexts, rolls back changed lease/revision and rejects promise results', () => {
    let saved: StrictWriteContext | undefined;
    withStrictWrite(db, lease, (ctx) => {
      saved = ctx;
    });
    expect(() => saved!.fenceChild(child)).toThrow(/expired/);
    expect(() =>
      withStrictWrite(db, lease, () => {
        db.exec("UPDATE runs SET owner_pid = 200 WHERE id = 'r1'");
      }),
    ).toThrow(/lease/);
    expect(() =>
      withStrictWrite(db, lease, () => {
        db.exec("UPDATE strict_runs SET protocol_revision = 42 WHERE root_id = 'r1'");
      }),
    ).toThrow(/revision/);
    expect(() => withStrictWrite(db, lease, () => Promise.resolve())).toThrow(/synchronous/);
    expect(revision(db)).toBe(1);
  });
});
