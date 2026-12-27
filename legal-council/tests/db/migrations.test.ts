import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, createCase, getCaseById, openDb, resetDb } from '../../src/db/index.js';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations, getCurrentVersion, SCHEMA_VERSION } from '../../src/db/migrations.js';
import { MIGRATION_SQL, MIGRATION_VERSION, migrationChecksum } from '../../src/db/schema.js';
import {
  FINAL_SCHEMA_SQL,
  MIGRATIONS_TABLE_SQL,
  RETIRE_UNUSED_SCHEMA_SQL,
} from '../../src/db/final-schema.js';
import { applyStrictV2Schema, STRICT_V2_SCHEMA_SQL } from '../../src/db/strict-v2-schema.js';
import { createHash } from 'node:crypto';
import { DOCUMENT_SIDES } from '../../src/types/domain.js';

// Shapes of the tables in databases created before version 2 (see the user's
// legacy database: runs without 'errored', transcripts with timestamp).
const LEGACY_SCHEMA = `
  CREATE TABLE cases (
    id TEXT PRIMARY KEY,
    procedure_type TEXT NOT NULL CHECK(procedure_type IN ('civil','penal')),
    role TEXT NOT NULL,
    proceeding_start_date TEXT NOT NULL,
    dossier_finalized INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    case_id TEXT NOT NULL REFERENCES cases(id),
    procedure_id TEXT NOT NULL DEFAULT '',
    procedure_version TEXT NOT NULL DEFAULT '',
    n_runs INTEGER NOT NULL DEFAULT 3,
    axes_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','completed','stopped_at_cap')),
    started_at TEXT,
    completed_at TEXT,
    profile_json TEXT NOT NULL DEFAULT '{}',
    cost_estimate_usd REAL NOT NULL DEFAULT 0,
    cost_cap_usd REAL NOT NULL DEFAULT 0
  );
  CREATE TABLE transcripts (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    sequence_number INTEGER NOT NULL,
    actor TEXT NOT NULL,
    act_type TEXT NOT NULL CHECK(act_type IN ('written','oral','ruling')),
    content TEXT NOT NULL,
    is_ai_generated INTEGER NOT NULL DEFAULT 0,
    timestamp TEXT NOT NULL
  );
  INSERT INTO cases (id, procedure_type, role, proceeding_start_date, created_at, updated_at)
    VALUES ('case-1', 'civil', 'attore', '2024-01-15', '2024-01-15', '2024-01-15');
  INSERT INTO runs (id, case_id, procedure_id, status, profile_json, cost_cap_usd)
    VALUES ('run-1', 'case-1', 'civil_ordinary', 'completed', '{"fidelity":"full"}', 12.5);
  INSERT INTO transcripts (id, run_id, sequence_number, actor, act_type, content, is_ai_generated, timestamp)
    VALUES ('t-1', 'run-1', 1, 'Judge', 'ruling', 'Sentenza', 1, '2024-01-16T10:00:00Z');
`;

function columns(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

function schemaOf(db: Database.Database, table: string) {
  const columnRows = db.pragma(`table_info(${table})`) as Array<Record<string, unknown>>;
  const indexRows = db.pragma(`index_list(${table})`) as Array<{ name: string }>;
  return {
    columns: columnRows.map((c) => JSON.stringify(c)).sort(),
    indexes: indexRows.map((i) => i.name).sort(),
  };
}

describe('schema migrations (final version and legacy adoption)', () => {
  let db: Database.Database | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it('upgrades a legacy-shaped database without losing rows', () => {
    db = new Database(':memory:');
    db.exec(LEGACY_SCHEMA);

    const result = applyMigrations(db);
    expect(result.applied).toBe(true);
    expect(getCurrentVersion(db)).toBe(SCHEMA_VERSION);

    expect(db.prepare('SELECT COUNT(*) AS n FROM cases').get()).toEqual({ n: 1 });
    const run = db.prepare('SELECT * FROM runs WHERE id = ?').get('run-1') as Record<
      string,
      unknown
    >;
    expect(run.status).toBe('completed');
    expect(run.profile_json).toBe('{"fidelity":"full"}');
    expect(run.cost_cap_usd).toBe(12.5);

    const transcript = db.prepare('SELECT * FROM transcripts WHERE id = ?').get('t-1') as Record<
      string,
      unknown
    >;
    expect(transcript.timestamp).toBe('2024-01-16T10:00:00Z');
    expect(transcript.phase_id).toBe('');
    expect(transcript.turn_act).toBe('');

    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('upgrades a legacy database that already holds orphan rows', () => {
    db = new Database(':memory:');
    db.exec(LEGACY_SCHEMA);
    // Written with foreign keys off: a transcript whose run no longer exists.
    db.pragma('foreign_keys = OFF');
    db.exec(`INSERT INTO transcripts (id, run_id, sequence_number, actor, act_type, content, is_ai_generated, timestamp)
      VALUES ('t-orphan', 'run-gone', 1, 'Judge', 'ruling', 'Orfano', 1, '2024-01-17T10:00:00Z')`);
    db.pragma('foreign_keys = ON');

    expect(applyMigrations(db).applied).toBe(true);
    expect(getCurrentVersion(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT COUNT(*) AS n FROM transcripts').get()).toEqual({ n: 2 });
  });

  it('adds api_keys.label and takes transcripts.created_at from the row timestamp', () => {
    db = new Database(':memory:');
    db.exec(LEGACY_SCHEMA);
    // An api_keys table written before the label column existed.
    db.exec(
      'CREATE TABLE api_keys (id TEXT PRIMARY KEY, provider TEXT NOT NULL, key_hash TEXT NOT NULL, created_at TEXT)',
    );
    db.prepare("INSERT INTO api_keys (id, provider, key_hash) VALUES ('k1', 'openai', 'h')").run();

    expect(applyMigrations(db).applied).toBe(true);
    expect(columns(db, 'api_keys')).toContain('label');
    expect(columns(db, 'transcripts')).toContain('created_at');
    expect(db.prepare("SELECT created_at FROM transcripts WHERE id = 't-1'").get()).toEqual({
      created_at: '2024-01-16T10:00:00Z',
    });
    expect(db.prepare("SELECT label FROM api_keys WHERE id = 'k1'").get()).toEqual({ label: null });
  });

  it('accepts every run status the engine writes after the upgrade', () => {
    db = new Database(':memory:');
    db.exec(LEGACY_SCHEMA);
    applyMigrations(db);

    for (const status of [
      'pending',
      'running',
      'completed',
      'stopped',
      'stopped_at_cap',
      'errored',
    ]) {
      expect(() =>
        db!.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, 'run-1'),
      ).not.toThrow();
    }
    expect(() =>
      db!.prepare('UPDATE runs SET status = ? WHERE id = ?').run('exploded', 'run-1'),
    ).toThrow();
  });

  it('gives a fresh database the engine columns and tables, recorded as versions 8 through 19', () => {
    db = new Database(':memory:');
    applyMigrations(db);

    expect(columns(db, 'transcripts')).toEqual(
      expect.arrayContaining(['phase_id', 'turn_act', 'timestamp']),
    );
    expect(columns(db, 'runs')).toEqual(
      expect.arrayContaining([
        'profile_json',
        'cost_estimate_usd',
        'cost_cap_usd',
        'error_message',
      ]),
    );
    expect(columns(db, 'app_state')).toEqual(['key', 'value', 'updated_at']);
    expect(columns(db, 'run_outcomes')).toEqual(
      expect.arrayContaining(['run_id', 'normalized_outcome', 'total_spend_usd']),
    );
    expect(columns(db, 'cost_events')).toEqual(expect.arrayContaining(['run_id', 'cost_usd']));
    expect(db.prepare('SELECT version FROM _migrations ORDER BY version').all()).toEqual([
      { version: 8 },
      { version: 9 },
      { version: 10 },
      { version: 11 },
      { version: 12 },
      { version: 13 },
      { version: 14 },
      { version: 15 },
      { version: 16 },
      { version: 17 },
      { version: 18 },
      { version: 19 },
    ]);
  });

  it('gives a legacy-adopted database the same runs and transcripts as a fresh one', () => {
    const fresh = new Database(':memory:');
    applyMigrations(fresh);
    db = new Database(':memory:');
    db.exec(LEGACY_SCHEMA);
    applyMigrations(db);

    for (const table of ['runs', 'transcripts']) {
      expect(schemaOf(db, table)).toEqual(schemaOf(fresh, table));
    }
    fresh.close();
  });

  it('is repeatable: a second run applies nothing and keeps the version', () => {
    db = new Database(':memory:');
    db.exec(LEGACY_SCHEMA);
    applyMigrations(db);
    const rowsBefore = db.prepare('SELECT version, checksum FROM _migrations').all();
    const again = applyMigrations(db);

    expect(again.applied).toBe(false);
    expect(again.version).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT version, checksum FROM _migrations').all()).toEqual(rowsBefore);
  });

  it('upgrades a v10 database while preserving rows, indexes, triggers and foreign keys', () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(FINAL_SCHEMA_SQL + RETIRE_UNUSED_SCHEMA_SQL);
    db.transaction(() => applyStrictV2Schema(db!))();
    const record = db.prepare('INSERT INTO _migrations (version, checksum) VALUES (?, ?)');
    for (const [version, sql] of [
      [8, FINAL_SCHEMA_SQL],
      [9, RETIRE_UNUSED_SCHEMA_SQL],
      [10, STRICT_V2_SCHEMA_SQL],
    ] as const) {
      const hash = createHash('sha256').update(sql).digest('hex');
      record.run(version, version === 10 ? hash : hash.slice(0, 16));
    }
    db.exec(`
      INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
        VALUES ('case-1', 'civil', 'attore', '2024-01-01');
      INSERT INTO documents VALUES ('doc-1', 'case-1', 'original.txt', 'attore', 'claim', 42, '2024-01-02');
      CREATE UNIQUE INDEX custom_document_path ON documents(file_path);
      CREATE TABLE document_refs (id TEXT PRIMARY KEY, document_id TEXT REFERENCES documents(id) ON DELETE CASCADE);
      INSERT INTO document_refs VALUES ('ref-1', 'doc-1');
      CREATE TABLE document_audit (document_id TEXT);
      CREATE TRIGGER audit_document AFTER INSERT ON documents BEGIN
        INSERT INTO document_audit VALUES (NEW.id);
      END;
    `);
    const original = db.prepare('SELECT * FROM documents').all();
    const history = db.prepare('SELECT version, checksum FROM _migrations ORDER BY version').all();
    expect(applyMigrations(db).version).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT * FROM documents').all()).toEqual(original);
    expect(
      db
        .prepare('SELECT version, checksum FROM _migrations WHERE version < 11 ORDER BY version')
        .all(),
    ).toEqual(history);
    expect(db.prepare('SELECT * FROM document_refs').all()).toEqual([
      { id: 'ref-1', document_id: 'doc-1' },
    ]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(schemaOf(db, 'documents').indexes).toEqual(
      expect.arrayContaining(['idx_documents_case_id', 'custom_document_path']),
    );
    const insert = db.prepare(
      'INSERT INTO documents (id, case_id, file_path, side, classification, size_bytes) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (const side of DOCUMENT_SIDES)
      insert.run(side, 'case-1', `${side}.txt`, side, 'evidence', 1);
    expect(db.prepare('SELECT COUNT(*) AS count FROM document_audit').get()).toEqual({
      count: DOCUMENT_SIDES.length,
    });
    expect(() => insert.run('bad', 'case-1', 'bad.txt', 'unknown', 'evidence', 1)).toThrow(
      /CHECK constraint failed/,
    );
    expect(() => insert.run('dup', 'case-1', 'original.txt', 'pm', 'claim', 1)).toThrow(
      /UNIQUE constraint failed/,
    );
    expect(() => insert.run('orphan', 'missing', 'orphan.txt', 'pm', 'claim', 1)).toThrow(
      /FOREIGN KEY constraint failed/,
    );
    expect(applyMigrations(db).applied).toBe(false);
    db.prepare("DELETE FROM cases WHERE id = 'case-1'").run();
    expect(db.prepare('SELECT * FROM document_refs').all()).toEqual([]);
  });

  it('rolls back v11 and restores foreign keys if the rebuild fails', () => {
    db = new Database(':memory:');
    db.exec(FINAL_SCHEMA_SQL + RETIRE_UNUSED_SCHEMA_SQL);
    db.transaction(() => applyStrictV2Schema(db!))();
    const record = db.prepare('INSERT INTO _migrations (version, checksum) VALUES (?, ?)');
    for (const [version, sql] of [
      [8, FINAL_SCHEMA_SQL],
      [9, RETIRE_UNUSED_SCHEMA_SQL],
      [10, STRICT_V2_SCHEMA_SQL],
    ] as const) {
      const hash = createHash('sha256').update(sql).digest('hex');
      record.run(version, version === 10 ? hash : hash.slice(0, 16));
    }
    db.exec('CREATE TABLE documents__v11 (id TEXT)');
    db.pragma('foreign_keys = ON');
    const original = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'documents'").get();
    expect(() => applyMigrations(db!)).toThrow();
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'documents'").get()).toEqual(
      original,
    );
    expect(getCurrentVersion(db)).toBe(10);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('verifies the checksum of each version: a corrupt value throws and changes nothing', () => {
    db = new Database(':memory:');
    applyMigrations(db);
    db.prepare('UPDATE _migrations SET checksum = ? WHERE version = ?').run('deadbeef', 8);

    expect(() => applyMigrations(db!)).toThrow(/Migration 8 checksum mismatch/);
    expect(db.prepare('SELECT checksum FROM _migrations WHERE version = ?').get(8)).toEqual({
      checksum: 'deadbeef',
    });
  });

  it('retires cases.dossier_finalized and keeps the newest api key per provider', () => {
    db = new Database(':memory:');
    db.exec(LEGACY_SCHEMA);
    db.exec(
      `CREATE TABLE api_keys (id TEXT PRIMARY KEY, provider TEXT NOT NULL, key_hash TEXT NOT NULL,
         label TEXT, created_at DATETIME NOT NULL DEFAULT (datetime('now')))`,
    );
    db.exec(`INSERT INTO api_keys (id, provider, key_hash, created_at) VALUES
      ('old', 'openai', 'h-old', '2024-01-01 00:00:00'),
      ('new', 'openai', 'h-new', '2024-06-01 00:00:00'),
      ('other', 'anthropic', 'h-other', '2024-01-01 00:00:00')`);

    applyMigrations(db);

    expect(columns(db, 'cases')).not.toContain('dossier_finalized');
    expect(db.prepare('SELECT id FROM api_keys ORDER BY id').all()).toEqual([
      { id: 'new' },
      { id: 'other' },
    ]);
    expect(() =>
      db!
        .prepare("INSERT INTO api_keys (id, provider, key_hash) VALUES ('dup', 'openai', 'h')")
        .run(),
    ).toThrow(/UNIQUE constraint failed/);
  });

  it('refuses a legacy database whose version-1 checksum is unknown, before changing anything', () => {
    db = new Database(':memory:');
    db.exec(LEGACY_SCHEMA);
    db.exec(MIGRATIONS_TABLE_SQL);
    db.prepare('INSERT INTO _migrations (version, checksum) VALUES (?, ?)').run(
      MIGRATION_VERSION,
      'not-a-real-checksum',
    );

    expect(() => applyMigrations(db!)).toThrow(/Migration 1 checksum mismatch/);
    expect(columns(db, 'transcripts')).not.toContain('phase_id');
    expect(getCurrentVersion(db)).toBe(MIGRATION_VERSION);
  });

  // The legacy tables are kept on purpose (dropping them would discard user rows).
  it('leaves the legacy sentenze, config and disclaimer tables and their rows alone', () => {
    db = new Database(':memory:');
    db.exec(`${LEGACY_SCHEMA}
      CREATE TABLE config (id INTEGER PRIMARY KEY CHECK (id = 1), section TEXT NOT NULL, "key" TEXT NOT NULL, value TEXT);
      CREATE TABLE disclaimer (id INTEGER PRIMARY KEY CHECK (id = 1), accepted INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE sentenze (id TEXT PRIMARY KEY, run_id TEXT NOT NULL);
      INSERT INTO config (id, section, "key", value) VALUES (1, 'general', 'initialized', '1');
      INSERT INTO disclaimer (id, accepted) VALUES (1, 1);
      INSERT INTO sentenze (id, run_id) VALUES ('s-1', 'run-1');`);

    applyMigrations(db);

    expect(db.prepare('SELECT value FROM config').all()).toEqual([{ value: '1' }]);
    expect(db.prepare('SELECT accepted FROM disclaimer').all()).toEqual([{ accepted: 1 }]);
    expect(db.prepare('SELECT id, run_id FROM sentenze').all()).toEqual([
      { id: 's-1', run_id: 'run-1' },
    ]);
  });

  it('maps legacy document classifications to the canonical six, keeping every row', () => {
    db = new Database(':memory:');
    db.exec(LEGACY_SCHEMA);
    db.exec(`CREATE TABLE documents (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id),
      file_path TEXT NOT NULL,
      side TEXT NOT NULL,
      classification TEXT NOT NULL CHECK(classification IN ('contract','letter','claim','judgment','proof','other')),
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT (datetime('now')))`);
    db.exec(`INSERT INTO documents (id, case_id, file_path, side, classification, size_bytes) VALUES
      ('d-contract', 'case-1', 'a.pdf', 'attore', 'contract', 10),
      ('d-letter', 'case-1', 'b.pdf', 'convenuto', 'letter', 20),
      ('d-judgment', 'case-1', 'c.pdf', 'convenuto', 'judgment', 30),
      ('d-proof', 'case-1', 'd.pdf', 'attore', 'proof', 40),
      ('d-claim', 'case-1', 'e.pdf', 'attore', 'claim', 50),
      ('d-other', 'case-1', 'f.pdf', 'attore', 'other', 60)`);

    expect(applyMigrations(db).applied).toBe(true);

    expect(
      db.prepare('SELECT id, classification, size_bytes FROM documents ORDER BY id').all(),
    ).toEqual([
      { id: 'd-claim', classification: 'claim', size_bytes: 50 },
      { id: 'd-contract', classification: 'other', size_bytes: 10 },
      { id: 'd-judgment', classification: 'other', size_bytes: 30 },
      { id: 'd-letter', classification: 'other', size_bytes: 20 },
      { id: 'd-other', classification: 'other', size_bytes: 60 },
      { id: 'd-proof', classification: 'evidence', size_bytes: 40 },
    ]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(schemaOf(db, 'documents').indexes).toContain('idx_documents_case_id');
    // The canonical CHECK is in force: a legacy value is refused, a canonical one accepted.
    const insert = (classification: string) =>
      db!
        .prepare(
          'INSERT INTO documents (id, case_id, file_path, side, classification, size_bytes) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(`d-${classification}`, 'case-1', 'x.pdf', 'attore', classification, 1);
    expect(() => insert('proof')).toThrow(/CHECK constraint failed/);
    expect(() => insert('defense')).not.toThrow();
  });

  it('gives a legacy documents table the fresh-install shape', () => {
    const fresh = new Database(':memory:');
    applyMigrations(fresh);
    db = new Database(':memory:');
    db.exec(LEGACY_SCHEMA);
    db.exec(`CREATE TABLE documents (id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES cases(id),
      file_path TEXT NOT NULL, side TEXT NOT NULL, classification TEXT NOT NULL CHECK(classification IN ('contract','claim','other')),
      size_bytes INTEGER NOT NULL DEFAULT 0, created_at DATETIME NOT NULL DEFAULT (datetime('now')))`);
    applyMigrations(db);

    expect(schemaOf(db, 'documents')).toEqual(schemaOf(fresh, 'documents'));
    fresh.close();
  });

  it('accepts the version-1 checksum recorded by builds that edited the base text', () => {
    db = new Database(':memory:');
    db.exec(LEGACY_SCHEMA);
    db.exec(MIGRATIONS_TABLE_SQL);
    db.prepare('INSERT INTO _migrations (version, checksum) VALUES (?, ?)').run(
      MIGRATION_VERSION,
      '-36fd0221',
    );

    expect(applyMigrations(db).version).toBe(SCHEMA_VERSION);
  });

  it('rolls back the whole upgrade when a step fails', () => {
    db = new Database(':memory:');
    // Version 1 recorded, the final version not yet.
    db.exec(MIGRATION_SQL);
    db.exec(MIGRATIONS_TABLE_SQL);
    db.prepare('INSERT INTO _migrations (version, checksum) VALUES (?, ?)').run(
      MIGRATION_VERSION,
      migrationChecksum(),
    );
    // Makes the runs rebuild fail after the transcript columns were already added.
    db.exec('CREATE TABLE runs__adopt (x INTEGER)');

    expect(() => applyMigrations(db!)).toThrow();

    expect(getCurrentVersion(db)).toBe(MIGRATION_VERSION);
    expect(columns(db, 'transcripts')).not.toContain('phase_id');
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'app_state'").get(),
    ).toBeUndefined();
  });
});

describe('migration runner on file databases', () => {
  let db: Database.Database;

  beforeEach(() => {
    resetDb();
  });

  afterEach(() => {
    if (db?.open) db.close();
    resetDb();
  });

  it('applies migrations only once', () => {
    db = new Database(':memory:');
    const result1 = applyMigrations(db);
    expect(result1.applied).toBe(true);

    const result2 = applyMigrations(db);
    expect(result2.applied).toBe(false);
  });

  it('reports correct version', () => {
    db = new Database(':memory:');
    applyMigrations(db);
    expect(getCurrentVersion(db)).toBe(SCHEMA_VERSION);
  });

  it('bootstraps a fresh database when opened and preserves data on reopen', () => {
    const directory = mkdtempSync(join(tmpdir(), 'legal-council-db-'));
    const path = join(directory, 'legal-council.db');
    try {
      db = openDb({ path });
      expect(getCurrentVersion(db)).toBe(SCHEMA_VERSION);
      createCase(db, {
        id: 'preserved-case',
        procedure_type: 'civil',
        role: 'attore',
        proceeding_start_date: '2025-01-01',
      });
      closeDb();

      db = openDb({ path });
      expect(getCurrentVersion(db)).toBe(SCHEMA_VERSION);
      expect(getCaseById(db, 'preserved-case')?.id).toBe('preserved-case');
    } finally {
      closeDb();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('adopts a database created before migrations were tracked without losing rows', () => {
    const directory = mkdtempSync(join(tmpdir(), 'legal-council-db-'));
    const path = join(directory, 'legal-council.db');
    try {
      // Shape of the `cases` table in databases created before _migrations existed.
      const legacy = new Database(path);
      legacy.exec(`
        CREATE TABLE cases (
          id TEXT PRIMARY KEY,
          procedure_type TEXT NOT NULL CHECK(procedure_type IN ('civil','penal')),
          role TEXT NOT NULL,
          proceeding_start_date TEXT NOT NULL,
          dossier_finalized INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);
      legacy
        .prepare(
          `INSERT INTO cases (id, procedure_type, role, proceeding_start_date, created_at, updated_at)
           VALUES ('legacy-case', 'civil', 'attore', '2024-01-15', '2024-01-15', '2024-01-15')`,
        )
        .run();
      legacy.close();

      db = openDb({ path });
      expect(getCurrentVersion(db)).toBe(SCHEMA_VERSION);
      expect(getCaseById(db, 'legacy-case')?.role).toBe('attore');
    } finally {
      closeDb();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back schema changes when a migration fails', () => {
    db = new Database(':memory:');
    db.exec('CREATE TABLE documents (id TEXT PRIMARY KEY)');

    expect(() => applyMigrations(db)).toThrow();
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cases'").get(),
    ).toBeUndefined();
    expect(getCurrentVersion(db)).toBe(0);
  });
});
