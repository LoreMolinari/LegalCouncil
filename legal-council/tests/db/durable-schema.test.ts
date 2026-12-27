import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyDurableSchema } from '../../src/db/durable-schema.js';
import { applyMigrations, getCurrentVersion, SCHEMA_VERSION } from '../../src/db/migrations.js';

const durableTables = [
  'durable_roots',
  'durable_children',
  'durable_actor_history',
  'durable_resume_requests',
];

function seedRuns(db: Database.Database): void {
  db.exec(`
    INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
      VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, parent_run_id) VALUES
      ('root', 'case', NULL), ('root2', 'case', NULL),
      ('child', 'case', 'root'), ('child2', 'case', 'root');
  `);
}

function seedDurable(db: Database.Database): void {
  db.exec(`
    INSERT INTO durable_roots (root_run_id, snapshot_json, revision, epoch)
      VALUES ('root', 'opaque snapshot', 0, 1), ('root2', '{}', 1, 2);
    INSERT INTO durable_children (child_run_id, root_run_id, checkpoint_json)
      VALUES ('child', 'root', 'opaque checkpoint');
    INSERT INTO durable_resume_requests (root_run_id, request_id, fingerprint, epoch)
      VALUES ('root', 'request', 'fingerprint', 1);
  `);
}

function schema(db: Database.Database): unknown[] {
  return db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name LIKE 'durable_%' OR name LIKE 'idx_durable_%' ORDER BY type, name",
    )
    .all();
}

describe('isolated durable schema DDL', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
  });

  afterEach(() => db.close());

  it('creates the same prototype schema on fresh and populated current databases without registering a migration', () => {
    // A fresh install and the proposed DDL can share the migration runner's transaction.
    db.transaction(() => {
      applyMigrations(db);
      applyDurableSchema(db);
    })();
    const freshSchema = schema(db);
    const columns = durableTables.map((name) =>
      (db.pragma(`table_info(${name})`) as Array<{ name: string }>).map((column) => column.name),
    );
    expect(columns).toEqual([
      ['root_run_id', 'snapshot_json', 'revision', 'epoch', 'owner_id', 'owner_pid', 'quiesced'],
      ['child_run_id', 'root_run_id', 'checkpoint_json', 'terminal_json'],
      [
        'attempt_id',
        'cost_event_id',
        'root_run_id',
        'child_run_id',
        'turn_ordinal',
        'phase_index',
        'phase_id',
        'turn_index',
        'round_index',
        'turn_act',
        'actor_index',
        'visible',
        'attempt_json',
      ],
      ['root_run_id', 'request_id', 'fingerprint', 'epoch'],
    ]);
    expect(getCurrentVersion(db)).toBe(SCHEMA_VERSION);

    const v9 = new Database(':memory:');
    try {
      v9.pragma('foreign_keys = ON');
      applyMigrations(v9);
      seedRuns(v9);
      const migrationsBefore = v9.prepare('SELECT * FROM _migrations ORDER BY version').all();
      const runsBefore = v9.prepare('SELECT * FROM runs ORDER BY id').all();
      expect(schema(v9)).toEqual([]); // Current migrations do not install the prototype DDL.
      v9.transaction(() => applyDurableSchema(v9))();
      expect(schema(v9)).toEqual(freshSchema);
      expect(v9.prepare('SELECT * FROM runs ORDER BY id').all()).toEqual(runsBefore);
      expect(v9.prepare('SELECT * FROM _migrations ORDER BY version').all()).toEqual(
        migrationsBefore,
      );
      expect(getCurrentVersion(v9)).toBe(SCHEMA_VERSION);
      expect(v9.pragma('foreign_key_check')).toEqual([]);
    } finally {
      v9.close();
    }
  });

  it('stores opaque text and nullable ownership and terminal values, with a root index', () => {
    applyMigrations(db);
    seedRuns(db);
    applyDurableSchema(db);
    seedDurable(db);
    expect(db.prepare('SELECT * FROM durable_roots WHERE root_run_id = ?').get('root')).toEqual({
      root_run_id: 'root',
      snapshot_json: 'opaque snapshot',
      revision: 0,
      epoch: 1,
      owner_id: null,
      owner_pid: null,
      quiesced: 0,
    });
    expect(db.prepare('SELECT terminal_json FROM durable_children').get()).toEqual({
      terminal_json: null,
    });
    db.prepare('UPDATE durable_roots SET owner_id = ?, owner_pid = ? WHERE root_run_id = ?').run(
      'owner',
      42,
      'root',
    );
    db.prepare('UPDATE durable_children SET terminal_json = ? WHERE child_run_id = ?').run(
      'opaque terminal',
      'child',
    );
    expect(db.pragma('index_info(idx_durable_children_root)')).toEqual([
      expect.objectContaining({ name: 'root_run_id' }),
    ]);
  });

  it('enforces all keys and scopes resume request IDs to their root', () => {
    applyMigrations(db);
    seedRuns(db);
    applyDurableSchema(db);
    seedDurable(db);
    expect(() =>
      db.exec(
        "INSERT INTO durable_roots (root_run_id, snapshot_json, revision, epoch, owner_id, owner_pid) VALUES ('root', '{}', 0, 1, NULL, NULL)",
      ),
    ).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      db.exec("INSERT INTO durable_children VALUES ('child', 'root2', '{}', NULL)"),
    ).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      db.exec("INSERT INTO durable_resume_requests VALUES ('root', 'request', 'other', 2)"),
    ).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      db.exec("INSERT INTO durable_resume_requests VALUES ('root2', 'request', 'other', 2)"),
    ).not.toThrow();
    for (const sql of [
      "INSERT INTO durable_roots (root_run_id, snapshot_json, revision, epoch, owner_id, owner_pid) VALUES (NULL, '{}', 0, 1, NULL, NULL)",
      "INSERT INTO durable_children VALUES (NULL, 'root', '{}', NULL)",
      "INSERT INTO durable_children VALUES ('child2', NULL, '{}', NULL)",
      "INSERT INTO durable_resume_requests VALUES ('root', NULL, 'fingerprint', 1)",
      "INSERT INTO durable_resume_requests VALUES (NULL, 'request2', 'fingerprint', 1)",
    ])
      expect(() => db.exec(sql)).toThrow(/NOT NULL constraint failed/);
  });

  it('enforces required values and integral revision and epoch bounds', () => {
    applyMigrations(db);
    seedRuns(db);
    applyDurableSchema(db);
    seedDurable(db);
    for (const sql of [
      "INSERT INTO durable_roots (root_run_id, snapshot_json, revision, epoch, owner_id, owner_pid) VALUES ('root2', NULL, 0, 1, NULL, NULL)",
      "INSERT INTO durable_children VALUES ('child2', 'root', NULL, NULL)",
      "INSERT INTO durable_resume_requests VALUES ('root', 'request2', NULL, 1)",
      "INSERT INTO durable_resume_requests VALUES ('root', 'request2', 'fp', NULL)",
      "UPDATE durable_roots SET revision = NULL WHERE root_run_id = 'root'",
      "UPDATE durable_roots SET epoch = NULL WHERE root_run_id = 'root'",
      "UPDATE durable_roots SET quiesced = NULL WHERE root_run_id = 'root'",
    ])
      expect(() => db.exec(sql)).toThrow(/NOT NULL constraint failed/);
    for (const sql of [
      "UPDATE durable_roots SET revision = -1 WHERE root_run_id = 'root'",
      "UPDATE durable_roots SET revision = 0.5 WHERE root_run_id = 'root'",
      "UPDATE durable_roots SET revision = 'bad' WHERE root_run_id = 'root'",
      "UPDATE durable_roots SET epoch = 0 WHERE root_run_id = 'root'",
      "UPDATE durable_roots SET epoch = 1.5 WHERE root_run_id = 'root'",
      "UPDATE durable_roots SET quiesced = -1 WHERE root_run_id = 'root'",
      "UPDATE durable_roots SET quiesced = 2 WHERE root_run_id = 'root'",
      "UPDATE durable_roots SET quiesced = 0.5 WHERE root_run_id = 'root'",
      "UPDATE durable_roots SET quiesced = 'bad' WHERE root_run_id = 'root'",
      "UPDATE durable_resume_requests SET epoch = 0 WHERE request_id = 'request'",
      "UPDATE durable_resume_requests SET epoch = 1.5 WHERE request_id = 'request'",
    ])
      expect(() => db.exec(sql)).toThrow(/CHECK constraint failed/);
  });

  it('enforces all foreign keys and cascades deletion from runs and roots', () => {
    applyMigrations(db);
    seedRuns(db);
    applyDurableSchema(db);
    seedDurable(db);
    for (const sql of [
      "INSERT INTO durable_roots (root_run_id, snapshot_json, revision, epoch, owner_id, owner_pid) VALUES ('missing', '{}', 0, 1, NULL, NULL)",
      "INSERT INTO durable_children VALUES ('missing', 'root', '{}', NULL)",
      "INSERT INTO durable_children VALUES ('child2', 'missing', '{}', NULL)",
      "INSERT INTO durable_resume_requests VALUES ('missing', 'request', 'fp', 1)",
    ])
      expect(() => db.exec(sql)).toThrow(/FOREIGN KEY constraint failed/);
    db.exec("DELETE FROM runs WHERE id = 'child'");
    expect(db.prepare('SELECT * FROM durable_children').all()).toEqual([]);
    db.exec("INSERT INTO durable_children VALUES ('child2', 'root', '{}', NULL)");
    db.exec("DELETE FROM durable_roots WHERE root_run_id = 'root'");
    expect(db.prepare('SELECT * FROM durable_children').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM durable_resume_requests').all()).toEqual([]);
    expect(db.prepare("SELECT id FROM runs WHERE id = 'child2'").get()).toEqual({ id: 'child2' });
    db.exec("DELETE FROM runs WHERE id = 'root2'");
    expect(db.prepare('SELECT * FROM durable_roots').all()).toEqual([]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('enforces history identities, position, ownership, visibility and immutability', () => {
    applyMigrations(db);
    seedRuns(db);
    applyDurableSchema(db);
    seedDurable(db);
    const insert = db.prepare(`INSERT INTO durable_actor_history VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const row = ['attempt', 'cost', 'root', 'child', 1, 0, 'phase', 0, null, 'act', 0, 1, '{}'];
    insert.run(...row);
    const replace = (index: number, value: unknown): unknown[] =>
      row.map((entry, i) => (i === index ? value : entry));
    expect(() => insert.run(...replace(1, 'other'))).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      db
        .prepare(
          `INSERT OR REPLACE INTO durable_actor_history VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(...row),
    ).toThrow(/UNIQUE constraint failed/);
    expect(db.prepare('SELECT attempt_json FROM durable_actor_history').get()).toEqual({
      attempt_json: '{}',
    });
    expect(() => insert.run(...replace(0, 'other'))).toThrow(/UNIQUE constraint failed/);
    const samePosition = row.map((v, i) => (i === 0 ? 'other' : i === 1 ? 'other-cost' : v));
    expect(() => insert.run(...samePosition)).toThrow(/UNIQUE constraint failed/);
    const distinct = row.map((v, i) =>
      i === 0 ? 'other' : i === 1 ? 'other-cost' : i === 10 ? 1 : v,
    );
    expect(() => insert.run(...distinct.map((v, i) => (i === 2 ? 'root2' : v)))).toThrow(
      /FOREIGN KEY constraint failed/,
    );
    expect(() => insert.run(...distinct.map((v, i) => (i === 3 ? 'missing' : v)))).toThrow(
      /FOREIGN KEY constraint failed/,
    );
    for (const [index, value] of [
      [4, -1],
      [5, 0.5],
      [7, -1],
      [8, -1],
      [10, -1],
      [11, 2],
    ] as const) {
      expect(() => insert.run(...distinct.map((v, i) => (i === index ? value : v)))).toThrow(
        /CHECK constraint failed/,
      );
    }
    expect(() => db.exec("UPDATE durable_actor_history SET attempt_json = 'changed'")).toThrow(
      /immutable/,
    );
    expect(() => db.exec('DELETE FROM durable_actor_history')).toThrow(/append-only/);
    expect(db.pragma('index_info(idx_durable_actor_history_root)')).toEqual([
      expect.objectContaining({ name: 'root_run_id' }),
      expect.objectContaining({ name: 'child_run_id' }),
    ]);
    db.exec("DELETE FROM runs WHERE id = 'child'");
    expect(db.prepare('SELECT * FROM durable_actor_history').all()).toEqual([]);
    db.exec("INSERT INTO durable_children VALUES ('child2', 'root', '{}', NULL)");
    insert.run(...row.map((v, i) => (i === 3 ? 'child2' : v)));
    db.exec("DELETE FROM durable_roots WHERE root_run_id = 'root'");
    expect(db.prepare('SELECT * FROM durable_actor_history').all()).toEqual([]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('rolls back earlier DDL and the migration record when a later table collides', () => {
    applyMigrations(db);
    seedRuns(db);
    db.exec('CREATE TABLE durable_children (sentinel TEXT)');
    const before = db.prepare('SELECT * FROM _migrations ORDER BY version').all();
    expect(() =>
      db.transaction(() => {
        applyDurableSchema(db);
        db.prepare("INSERT INTO _migrations (version, checksum) VALUES (10, 'test')").run();
      })(),
    ).toThrow(/already exists/);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'durable_roots'").get(),
    ).toBeUndefined();
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'durable_resume_requests'").get(),
    ).toBeUndefined();
    expect(db.pragma('table_info(durable_children)')).toEqual([
      expect.objectContaining({ name: 'sentinel' }),
    ]);
    expect(db.prepare('SELECT * FROM _migrations ORDER BY version').all()).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 4 });
  });

  it('rolls back all DDL if recording the version fails after DDL succeeds', () => {
    applyMigrations(db);
    const before = db.prepare('SELECT * FROM _migrations ORDER BY version').all();
    expect(() =>
      db.transaction(() => {
        applyDurableSchema(db);
        db.prepare("INSERT INTO _migrations (version, checksum) VALUES (9, 'duplicate')").run();
      })(),
    ).toThrow(/UNIQUE constraint failed/);
    expect(schema(db)).toEqual([]);
    expect(db.prepare('SELECT * FROM _migrations ORDER BY version').all()).toEqual(before);
  });
});
