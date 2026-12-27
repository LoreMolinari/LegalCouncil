import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, getCurrentVersion, SCHEMA_VERSION } from '../../src/db/migrations.js';
import { applyStrictSchemaV1, STRICT_SCHEMA_V1_SQL } from '../../src/db/strict-schema.js';

const hash = 'a'.repeat(64);
const tables = [
  'strict_runs',
  'strict_attempts',
  'strict_checkpoints',
  'strict_calls',
  'strict_resume_requests',
];
const allTables = [...tables, 'strict_call_receipts'];

function sha(json: string): string {
  return createHash('sha256').update(json, 'utf8').digest('hex');
}

function receiptInsert(db: Database.Database) {
  const statement = db.prepare(`INSERT INTO strict_call_receipts
    (call_id, operation, payload_json, payload_sha256, checkpoint_json, checkpoint_sha256, transcript_json, transcript_sha256, cost_timestamp_json, cost_timestamp_sha256, cost_event_id)
    VALUES (?, ?, ?, ?, '{}', '${sha('{}')}', ?, ?, ?, ?, ?)`);
  return {
    run(...values: unknown[]) {
      const timestamp = values[6] === null ? 'null' : '"now"';
      return statement.run(...values.slice(0, 6), timestamp, sha(timestamp), values[6]);
    },
  };
}

function objects(db: Database.Database): unknown[] {
  return db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name LIKE 'strict_%' AND name NOT LIKE 'strict_v2_%' ORDER BY type, name",
    )
    .all();
}

function setupRuns(db: Database.Database): void {
  db.exec(`
    INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
      VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, parent_run_id) VALUES
      ('r1', 'case', NULL), ('r2', 'case', NULL),
      ('c1', 'case', 'r1'), ('c2', 'case', 'r2');
  `);
}

function seed(db: Database.Database): void {
  const root = db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)');
  root.run('r1', '{}', hash);
  root.run('r2', '{}', hash);
  db.exec(`INSERT INTO strict_attempts VALUES
    ('r1', 1, 100, 'active', 'start', NULL),
    ('r2', 1, 200, 'active', 'start', NULL)`);
  const child = db.prepare('INSERT INTO strict_checkpoints VALUES (?, ?, 1, 1, ?, ?)');
  child.run('c1', 'r1', '{}', hash);
  child.run('c2', 'r2', '{}', hash);
  db.exec("INSERT INTO strict_calls VALUES ('call1', 'r1', 1, 'c1', 0, 0, 'dispatched')");
  db.prepare('INSERT INTO strict_resume_requests VALUES (?, ?, ?, ?, ?)').run(
    'r1',
    'req',
    hash,
    1,
    'accepted',
  );
}

describe('proposed isolated strict schema v1', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db);
  });
  afterEach(() => db.close());

  it('is not installed by existing migrations, and adds only new objects to the current schema', () => {
    setupRuns(db);
    const runs = db.prepare('SELECT * FROM runs ORDER BY id').all();
    const migrations = db.prepare('SELECT * FROM _migrations ORDER BY version').all();
    expect(objects(db)).toEqual([]);
    db.transaction(() => applyStrictSchemaV1(db))();
    expect(allTables.map((table) => db.pragma(`table_info(${table})`))).toEqual(
      allTables.map(() => expect.arrayContaining([expect.objectContaining({ notnull: 1 })])),
    );
    expect(getCurrentVersion(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT * FROM runs ORDER BY id').all()).toEqual(runs);
    expect(db.prepare('SELECT * FROM _migrations ORDER BY version').all()).toEqual(migrations);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(() => db.transaction(() => applyStrictSchemaV1(db))()).toThrow(/already exists/);
  });

  it('exposes the same SQL for use by a migration transaction', () => {
    const other = new Database(':memory:');
    try {
      other.pragma('foreign_keys = ON');
      applyMigrations(other);
      other.transaction(() => other.exec(STRICT_SCHEMA_V1_SQL))();
      db.transaction(() => applyStrictSchemaV1(db))();
      expect(objects(other)).toEqual(objects(db));
    } finally {
      other.close();
    }
  });

  it('preserves the historical prototype DDL used by legacy isolation', () => {
    expect(sha(STRICT_SCHEMA_V1_SQL)).toBe(
      '6f033f6e8dee301cadd904ee22c2ef1ce98e2c84017c2c70f8cc622193c9b59e',
    );
  });

  it('requires a transaction and foreign key enforcement without modifying connection settings', () => {
    expect(() => applyStrictSchemaV1(db)).toThrow(/transaction/);
    db.pragma('foreign_keys = OFF');
    expect(() => db.transaction(() => applyStrictSchemaV1(db))()).toThrow(/foreign key/);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(0);
    expect(objects(db)).toEqual([]);
  });

  it('enforces integral bounds, states, required fields, JSON syntax and hash format', () => {
    setupRuns(db);
    db.transaction(() => applyStrictSchemaV1(db))();
    seed(db);
    const badSql = [
      'UPDATE strict_runs SET protocol_version = 2',
      'UPDATE strict_runs SET protocol_version = 1.5',
      'UPDATE strict_runs SET protocol_revision = -1',
      'UPDATE strict_runs SET protocol_revision = 0.5',
      "UPDATE strict_runs SET snapshot_json = 'not json'",
      "UPDATE strict_runs SET snapshot_json = x'7b7d'",
      "UPDATE strict_runs SET snapshot_sha256 = 'bad'",
      `UPDATE strict_runs SET snapshot_sha256 = '${'A'.repeat(64)}'`,
      'UPDATE strict_attempts SET generation = 0',
      'UPDATE strict_attempts SET generation = 1.5',
      'UPDATE strict_attempts SET owner_pid = 0',
      'UPDATE strict_attempts SET owner_pid = 1.5',
      "UPDATE strict_attempts SET state = 'unknown'",
      "UPDATE strict_attempts SET ended_at = 'end' WHERE state = 'active'",
      "UPDATE strict_attempts SET state = 'drained' WHERE state = 'active'",
      "UPDATE strict_attempts SET started_at = ''",
      'UPDATE strict_checkpoints SET protocol_version = 0',
      'UPDATE strict_checkpoints SET revision = 0',
      'UPDATE strict_checkpoints SET revision = 1.5',
      "UPDATE strict_checkpoints SET checkpoint_json = '{'",
      "UPDATE strict_checkpoints SET checkpoint_sha256 = 'bad'",
      'UPDATE strict_calls SET generation = 0',
      'UPDATE strict_calls SET turn_ordinal = -1',
      'UPDATE strict_calls SET turn_ordinal = 0.5',
      'UPDATE strict_calls SET actor_index = -1',
      'UPDATE strict_calls SET actor_index = 0.5',
      "UPDATE strict_calls SET state = 'pending'",
      'UPDATE strict_resume_requests SET generation = 0',
      "UPDATE strict_resume_requests SET approval_sha256 = 'bad'",
      "UPDATE strict_resume_requests SET accepted_at = ''",
    ];
    for (const sql of badSql)
      expect(() => db.exec(sql), sql).toThrow(
        /CHECK constraint failed|immutable|invalid strict call state transition/,
      );
    const updateHash = db.prepare('UPDATE strict_runs SET snapshot_sha256 = ?');
    expect(() => updateHash.run(`${'a'.repeat(32)}\0${'b'.repeat(31)}`)).toThrow(
      /CHECK constraint failed/,
    );
    expect(() => updateHash.run(`${hash}\0suffix`)).toThrow(/CHECK constraint failed/);
    for (const sql of [
      'UPDATE strict_runs SET root_id = NULL',
      'UPDATE strict_runs SET snapshot_json = NULL',
      'UPDATE strict_attempts SET owner_pid = NULL',
      'UPDATE strict_checkpoints SET child_id = NULL',
      'UPDATE strict_calls SET call_id = NULL',
      'UPDATE strict_resume_requests SET request_id = NULL',
    ])
      expect(() => db.exec(sql), sql).toThrow(/NOT NULL constraint failed|immutable/);
  });

  it('enforces active attempt, global call and actor identities and root-scoped request IDs', () => {
    setupRuns(db);
    db.transaction(() => applyStrictSchemaV1(db))();
    seed(db);
    expect(() =>
      db.exec("INSERT INTO strict_attempts VALUES ('r1', 2, 100, 'active', 'start', NULL)"),
    ).toThrow(/UNIQUE/);
    db.exec("UPDATE strict_attempts SET state = 'drained', ended_at = 'end' WHERE root_id = 'r1'");
    db.exec("INSERT INTO strict_attempts VALUES ('r1', 2, 100, 'active', 'start', NULL)");
    expect(() =>
      db.exec("INSERT INTO strict_calls VALUES ('call1', 'r2', 1, 'c2', 0, 0, 'dispatched')"),
    ).toThrow(/UNIQUE|already exists/);
    expect(() =>
      db.exec("INSERT INTO strict_calls VALUES ('call2', 'r1', 2, 'c1', 0, 0, 'dispatched')"),
    ).toThrow(/UNIQUE|already exists/);
    db.exec("INSERT INTO strict_calls VALUES ('call2', 'r1', 2, 'c1', 0, 1, 'committed')");
    db.exec("INSERT INTO strict_calls VALUES ('call3', 'r2', 1, 'c2', 0, 0, 'uncertain')");
    const request = db.prepare('INSERT INTO strict_resume_requests VALUES (?, ?, ?, ?, ?)');
    expect(() => request.run('r1', 'req', hash, 2, 'accepted')).toThrow(/UNIQUE/);
    expect(() => request.run('r2', 'req', hash, 1, 'accepted')).not.toThrow();
  });

  it('enforces parent, attempt and child/root foreign keys and blocks deletion with calls', () => {
    setupRuns(db);
    db.transaction(() => applyStrictSchemaV1(db))();
    seed(db);
    for (const sql of [
      `INSERT INTO strict_runs VALUES ('missing', 1, '{}', '${hash}', 0)`,
      "INSERT INTO strict_attempts VALUES ('missing', 1, 1, 'active', 'start', NULL)",
      `INSERT INTO strict_checkpoints VALUES ('missing', 'r1', 1, 1, '{}', '${hash}')`,
      "INSERT INTO strict_calls VALUES ('x', 'r1', 2, 'c1', 1, 0, 'dispatched')",
      "INSERT INTO strict_calls VALUES ('x', 'r2', 1, 'c1', 1, 0, 'dispatched')",
      `INSERT INTO strict_resume_requests VALUES ('r1', 'other', '${hash}', 2, 'now')`,
    ])
      expect(() => db.exec(sql), sql).toThrow(/FOREIGN KEY constraint failed/);
    receiptInsert(db).run('call1', 'failure', '{}', sha('{}'), 'null', sha('null'), null);
    expect(() => db.exec("DELETE FROM runs WHERE id = 'r1'")).toThrow(/immutable/);
    expect(() => db.exec("DELETE FROM cases WHERE id = 'case'")).toThrow(/immutable/);
    expect(db.prepare("SELECT id FROM cases WHERE id = 'case'").get()).toEqual({ id: 'case' });
    db.exec("DELETE FROM runs WHERE id = 'r2'");
    for (const table of tables) {
      expect(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE root_id = 'r2'`).get()).toEqual({
        n: 0,
      });
    }
    expect(db.prepare('SELECT count(*) AS n FROM strict_call_receipts').get()).toEqual({ n: 1 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('stores per-call settled receipts independent of checkpoint progress', () => {
    setupRuns(db);
    db.transaction(() => applyStrictSchemaV1(db))();
    seed(db);
    // The schema permits fixtures without dispatch receipts; the writer requires them.
    expect(db.prepare('SELECT * FROM strict_call_receipts').all()).toEqual([]);
    db.exec(`
      INSERT INTO strict_calls VALUES ('invisible', 'r1', 1, 'c1', 1, 0, 'committed');
      INSERT INTO strict_calls VALUES ('failed', 'r1', 1, 'c1', 2, 0, 'uncertain');
      INSERT INTO strict_calls VALUES ('failed-no-cost', 'r1', 1, 'c1', 3, 0, 'uncertain');
      INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
        VALUES ('call1', 'c1', 'now', 'openai', 'm', 0), ('failed', 'c1', 'now', 'openai', 'm', 0.5);
      UPDATE strict_calls SET state = 'committed' WHERE call_id = 'call1';
    `);
    const insert = receiptInsert(db);
    const payloads = [
      '{"actorIndex":0,"callId":"call1","cost":{"costUsd":0,"id":"call1","model":"m","provider":"openai","runId":"c1"},"costComplete":true,"result":{"actType":"oral","content":"answer","isAiGenerated":true},"write":{"childId":"c1","expectedRevision":2,"lease":{"epoch":1,"rootId":"r1"}}}',
      '{"actorIndex":0,"callId":"invisible","cost":null,"costComplete":false,"result":{"actType":"oral","content":"hidden","isAiGenerated":true},"write":{"childId":"c1","expectedRevision":4,"lease":{"epoch":1,"rootId":"r1"}}}',
      '{"actorIndex":0,"callId":"failed","knownCost":{"costUsd":0.5,"id":"failed","model":"m","provider":"openai","runId":"c1"},"redactedError":"failed","write":{"childId":"c1","expectedRevision":6,"lease":{"epoch":1,"rootId":"r1"}}}',
    ];
    const visible =
      '{"act_type":"oral","actor":"judge","content":"answer","id":"t1","is_ai_generated":true,"phase_id":"p","run_id":"c1","sequence_number":1,"timestamp":"now","turn_act":"question"}';
    insert.run('call1', 'success', payloads[0], sha(payloads[0]), visible, sha(visible), 'call1');
    insert.run('invisible', 'success', payloads[1], sha(payloads[1]), 'null', sha('null'), null);
    insert.run('failed', 'failure', payloads[2], sha(payloads[2]), 'null', sha('null'), 'failed');
    const noCost =
      '{"actorIndex":0,"callId":"failed-no-cost","knownCost":null,"redactedError":"failed","write":{"childId":"c1","expectedRevision":8,"lease":{"epoch":1,"rootId":"r1"}}}';
    insert.run('failed-no-cost', 'failure', noCost, sha(noCost), 'null', sha('null'), null);
    const receipts = db.prepare('SELECT * FROM strict_call_receipts ORDER BY call_id').all();
    db.exec(
      `UPDATE strict_checkpoints SET revision = 99, checkpoint_json = '{"openTurn":null}' WHERE child_id = 'c1'`,
    );
    expect(db.prepare('SELECT * FROM strict_call_receipts ORDER BY call_id').all()).toEqual(
      receipts,
    );
    expect(
      db.prepare("SELECT transcript_json FROM strict_call_receipts WHERE call_id = 'call1'").get(),
    ).toEqual({ transcript_json: visible });
    expect(
      db
        .prepare(
          "SELECT payload_json, transcript_json FROM strict_call_receipts WHERE call_id = 'invisible'",
        )
        .get(),
    ).toEqual({ payload_json: payloads[1], transcript_json: 'null' });
    expect(
      db.prepare("SELECT payload_json FROM strict_call_receipts WHERE call_id = 'failed'").get(),
    ).toEqual({ payload_json: payloads[2] });
    expect(
      db
        .prepare(
          "SELECT payload_json, cost_event_id FROM strict_call_receipts WHERE call_id = 'failed-no-cost'",
        )
        .get(),
    ).toEqual({ payload_json: noCost, cost_event_id: null });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('constrains receipt identity, foreign keys, JSON and hashes, and protects immutable history', () => {
    setupRuns(db);
    db.transaction(() => applyStrictSchemaV1(db))();
    seed(db);
    db.exec(`
      INSERT INTO strict_calls VALUES ('other', 'r1', 1, 'c1', 1, 0, 'dispatched');
      INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
        VALUES ('call1', 'c1', 'now', 'openai', 'm', 1), ('other', 'c1', 'now', 'openai', 'm', 2);
    `);
    const insert = receiptInsert(db);
    insert.run('call1', 'success', '{}', sha('{}'), 'null', sha('null'), 'call1');
    expect(() =>
      insert.run('call1', 'success', '{}', sha('{}'), 'null', sha('null'), 'call1'),
    ).toThrow(/already exists/);
    expect(() =>
      insert.run('missing', 'success', '{}', sha('{}'), 'null', sha('null'), null),
    ).toThrow(/FOREIGN KEY/);
    expect(() =>
      insert.run('other', 'success', '{}', sha('{}'), 'null', sha('null'), 'call1'),
    ).toThrow(/CHECK|UNIQUE/);
    expect(() =>
      insert.run('other', 'success', '{}', sha('{}'), 'null', sha('null'), 'other-missing'),
    ).toThrow(/CHECK/);
    db.exec("DELETE FROM cost_events WHERE id = 'other'");
    expect(() =>
      insert.run('other', 'success', '{}', sha('{}'), 'null', sha('null'), 'other'),
    ).toThrow(/FOREIGN KEY/);
    for (const values of [
      ['bad', '{}', hash, 'null', hash],
      ['success', '{', hash, 'null', hash],
      ['success', 'null', hash, 'null', hash],
      ['success', '{}', 'bad', 'null', hash],
      ['success', '{}', hash, '[]', hash],
      ['success', '{}', hash, 'null', 'A'.repeat(64)],
      ['failure', '{}', hash, '{}', hash],
    ])
      expect(() => insert.run('other', ...values, null)).toThrow(/CHECK|malformed JSON/);
    expect(() => db.exec("DELETE FROM cost_events WHERE id = 'call1'")).toThrow(/FOREIGN KEY/);
    expect(() => db.exec("DELETE FROM strict_calls WHERE call_id = 'call1'")).toThrow(/immutable/);
    expect(() => db.exec("DELETE FROM strict_call_receipts WHERE call_id = 'call1'")).toThrow(
      /immutable/,
    );
    expect(() =>
      db.exec("UPDATE strict_call_receipts SET payload_json = '{}' WHERE call_id = 'call1'"),
    ).toThrow(/immutable/);
    expect(() =>
      db.exec(
        `INSERT OR REPLACE INTO strict_call_receipts VALUES ('call1','success','{}','${sha('{}')}','{}','${sha('{}')}','null','${sha('null')}','null','${sha('null')}','call1')`,
      ),
    ).toThrow(/already exists/);
    expect(() =>
      db.exec(
        "INSERT OR REPLACE INTO strict_calls VALUES ('call1', 'r1', 1, 'c1', 0, 0, 'dispatched')",
      ),
    ).toThrow(/already exists/);
    expect(() =>
      db.exec("UPDATE strict_calls SET actor_index = 4 WHERE call_id = 'call1'"),
    ).toThrow(/immutable/);
    db.exec("UPDATE strict_calls SET state = 'committed' WHERE call_id = 'call1'");
    expect(() =>
      db.exec("UPDATE strict_calls SET state = 'dispatched' WHERE call_id = 'call1'"),
    ).toThrow(/state transition/);
    expect(() =>
      receiptInsert(db).run('call1', 'failure', '{}', sha('{}'), 'null', sha('null'), null),
    ).toThrow(/already exists/);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('rolls back call settlement, cost, transcript and checkpoint when receipt insertion fails', () => {
    setupRuns(db);
    db.transaction(() => applyStrictSchemaV1(db))();
    seed(db);
    expect(() =>
      db.transaction(() => {
        db.exec(`
        UPDATE strict_calls SET state = 'committed' WHERE call_id = 'call1';
        UPDATE strict_checkpoints SET revision = 2, checkpoint_json = '{"openTurn":null}' WHERE child_id = 'c1';
        INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd) VALUES ('call1', 'c1', 'now', 'openai', 'm', 1);
        INSERT INTO transcripts (id, run_id, sequence_number, actor, act_type, content) VALUES ('t1', 'c1', 1, 'judge', 'oral', 'answer');
      `);
        receiptInsert(db).run('call1', 'success', '{}', 'bad', 'null', sha('null'), 'call1');
      })(),
    ).toThrow(/CHECK/);
    expect(db.prepare("SELECT state FROM strict_calls WHERE call_id = 'call1'").get()).toEqual({
      state: 'dispatched',
    });
    expect(
      db
        .prepare("SELECT revision, checkpoint_json FROM strict_checkpoints WHERE child_id = 'c1'")
        .get(),
    ).toEqual({ revision: 1, checkpoint_json: '{}' });
    expect(db.prepare('SELECT * FROM cost_events').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM transcripts').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM strict_call_receipts').all()).toEqual([]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('rolls back prior DDL and data if a later name collides', () => {
    setupRuns(db);
    db.exec('CREATE TABLE strict_calls (sentinel TEXT)');
    const before = db.prepare('SELECT * FROM _migrations ORDER BY version').all();
    expect(() =>
      db.transaction(() => {
        db.exec("UPDATE runs SET status = 'stopped' WHERE id = 'r1'");
        applyStrictSchemaV1(db);
        db.prepare("INSERT INTO _migrations (version, checksum) VALUES (10, 'test')").run();
      })(),
    ).toThrow(/already exists/);
    expect(objects(db)).toEqual([expect.objectContaining({ name: 'strict_calls' })]);
    expect(db.prepare("SELECT status FROM runs WHERE id = 'r1'").get()).toEqual({
      status: 'pending',
    });
    expect(db.prepare('SELECT * FROM _migrations ORDER BY version').all()).toEqual(before);
  });

  it('rolls back complete DDL if the migration record fails', () => {
    const before = db.prepare('SELECT * FROM _migrations ORDER BY version').all();
    expect(() =>
      db.transaction(() => {
        applyStrictSchemaV1(db);
        db.prepare("INSERT INTO _migrations (version, checksum) VALUES (9, 'duplicate')").run();
      })(),
    ).toThrow(/UNIQUE/);
    expect(objects(db)).toEqual([]);
    expect(db.prepare('SELECT * FROM _migrations ORDER BY version').all()).toEqual(before);
  });
});
