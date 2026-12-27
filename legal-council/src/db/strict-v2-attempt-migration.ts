import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { strictSchemaTables } from './strict-isolation-schema.js';
import { STRICT_V2_SCHEMA_SQL } from './strict-v2-schema.js';
import type { StrictV2Version16Expectations } from './strict-v2-versioned-schema.js';

export const STRICT_V2_ATTEMPT_VERSION = 16;

const oldTable = STRICT_V2_SCHEMA_SQL.match(/CREATE TABLE strict_v2_attempts \([\s\S]*?\n\);/)![0];
const oldIndex = STRICT_V2_SCHEMA_SQL.match(
  /CREATE UNIQUE INDEX strict_v2_one_live_attempt[\s\S]*?;/,
)![0];
const oldTriggers = Array.from(
  STRICT_V2_SCHEMA_SQL.matchAll(/CREATE TRIGGER strict_v2_attempt_\w+[\s\S]*?END;/g),
  (match) => match[0],
);

const table = `
CREATE TABLE strict_v2_attempts__v16 (
  root_id TEXT NOT NULL REFERENCES strict_v2_roots(root_id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  worker_pid INTEGER CHECK (worker_pid IS NULL OR
    (typeof(worker_pid) = 'integer' AND worker_pid > 0 AND worker_pid <= 9007199254740991)),
  process_identity TEXT CHECK (length(process_identity) > 0),
  handshake_nonce_id TEXT NOT NULL CHECK (length(handshake_nonce_id) > 0),
  state TEXT NOT NULL CHECK (state IN ('unbound','active','draining','drained','orphaned','abandoned')),
  started_at TEXT NOT NULL CHECK (length(started_at) > 0),
  ended_at TEXT,
  CHECK ((worker_pid IS NULL AND process_identity IS NULL AND state IN ('unbound','abandoned')) OR
         (worker_pid IS NOT NULL AND process_identity IS NOT NULL AND state IN ('active','draining','drained','orphaned'))),
  CHECK ((state IN ('unbound','active','draining') AND ended_at IS NULL) OR
         (state IN ('drained','orphaned','abandoned') AND ended_at IS NOT NULL AND length(ended_at) > 0)),
  PRIMARY KEY (root_id, generation)
);
`;

const protections = `
CREATE UNIQUE INDEX strict_v2_one_live_attempt ON strict_v2_attempts(root_id)
  WHERE state IN ('unbound','active','draining');
CREATE TRIGGER strict_v2_attempt_no_delete BEFORE DELETE ON strict_v2_attempts
BEGIN SELECT RAISE(ABORT, 'strict attempt cannot be deleted'); END;
CREATE TRIGGER strict_v2_attempt_no_replace BEFORE INSERT ON strict_v2_attempts
WHEN EXISTS (SELECT 1 FROM strict_v2_attempts WHERE root_id = NEW.root_id AND
 (generation = NEW.generation OR (state IN ('unbound','active','draining') AND NEW.state IN ('unbound','active','draining'))))
BEGIN SELECT RAISE(ABORT, 'strict attempt already exists'); END;
CREATE TRIGGER strict_v2_attempt_identity_immutable BEFORE UPDATE ON strict_v2_attempts
WHEN NEW.root_id IS NOT OLD.root_id OR NEW.generation IS NOT OLD.generation OR
 NEW.handshake_nonce_id IS NOT OLD.handshake_nonce_id OR NEW.started_at IS NOT OLD.started_at OR
 ((NEW.worker_pid IS NOT OLD.worker_pid OR NEW.process_identity IS NOT OLD.process_identity) AND
  NOT (OLD.state = 'unbound' AND NEW.state = 'active' AND OLD.worker_pid IS NULL AND
       OLD.process_identity IS NULL AND NEW.worker_pid IS NOT NULL AND NEW.process_identity IS NOT NULL)) OR
 (NEW.state IS NOT OLD.state AND NOT ((OLD.state = 'unbound' AND NEW.state IN ('active','abandoned')) OR
 (OLD.state = 'active' AND NEW.state IN ('draining','orphaned')) OR
 (OLD.state = 'draining' AND NEW.state IN ('drained','orphaned')))) OR
 (OLD.ended_at IS NOT NULL AND NEW.ended_at IS NOT OLD.ended_at)
BEGIN SELECT RAISE(ABORT, 'invalid strict attempt change'); END;
`;

export const STRICT_V2_ATTEMPT_MIGRATION_SQL = `${table}
INSERT INTO strict_v2_attempts__v16
  (root_id, generation, worker_pid, process_identity, handshake_nonce_id, state, started_at, ended_at)
SELECT root_id, generation, worker_pid, process_identity, handshake_nonce_id, state, started_at, ended_at
FROM strict_v2_attempts;
DROP TABLE strict_v2_attempts;
ALTER TABLE strict_v2_attempts__v16 RENAME TO strict_v2_attempts;
${protections}`;

const STRICT_V2_ATTEMPT_CHECKSUM = createHash('sha256')
  .update(STRICT_V2_ATTEMPT_MIGRATION_SQL)
  .digest('hex')
  .slice(0, 16);

const STRICT_V2_ATTEMPT_TABLE_SQL = table
  .trim()
  .replace('CREATE TABLE strict_v2_attempts__v16', 'CREATE TABLE "strict_v2_attempts"')
  .slice(0, -1);

const version10Protections = [
  ...STRICT_V2_SCHEMA_SQL.matchAll(/CREATE (?:UNIQUE )?INDEX (\w+)[\s\S]*?;/g),
  ...STRICT_V2_SCHEMA_SQL.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\bEND;/g),
].map((match) => ({ name: match[1], sql: match[0].slice(0, -1) }));
const version16Protections = [
  ...protections.matchAll(/CREATE (?:UNIQUE )?INDEX (\w+)[\s\S]*?;/g),
  ...protections.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\bEND;/g),
].map((match) => ({ name: match[1], sql: match[0].slice(0, -1) }));

export const STRICT_V2_VERSION16_EXPECTATIONS: StrictV2Version16Expectations = {
  checksum: STRICT_V2_ATTEMPT_CHECKSUM,
  tables: strictSchemaTables(STRICT_V2_SCHEMA_SQL).map((definition) =>
    definition.name === 'strict_v2_attempts'
      ? { name: definition.name, sql: STRICT_V2_ATTEMPT_TABLE_SQL }
      : definition,
  ),
  protections: version10Protections.map(
    (definition) => version16Protections.find(({ name }) => name === definition.name) ?? definition,
  ),
};

function assertOldSchema(db: Database.Database): void {
  if (!db.inTransaction) throw new Error('Strict v2 attempt migration requires a transaction');
  const expected = [oldTable, oldIndex, ...oldTriggers];
  for (const sql of expected) {
    const name = sql.match(/^CREATE (?:UNIQUE )?(?:TABLE|INDEX|TRIGGER) (\w+)/)![1];
    const row = db
      .prepare('SELECT sql FROM main.sqlite_master WHERE name = ? COLLATE NOCASE')
      .get(name) as { sql: string | null } | undefined;
    if (row?.sql !== sql.slice(0, -1))
      throw new Error(`Unexpected old strict v2 attempt DDL: ${name}`);
  }
  const extras = db
    .prepare(
      `SELECT name FROM main.sqlite_master WHERE tbl_name = 'strict_v2_attempts'
       AND type IN ('index', 'trigger') AND sql IS NOT NULL
       AND name NOT IN ('strict_v2_one_live_attempt', 'strict_v2_attempt_no_delete',
         'strict_v2_attempt_no_replace', 'strict_v2_attempt_identity_immutable')`,
    )
    .all();
  if (extras.length) throw new Error('Unexpected strict v2 attempt index or trigger');
  if (
    db
      .prepare(
        `SELECT 1 FROM main.sqlite_master WHERE name = 'strict_v2_attempts__v16' COLLATE NOCASE
         UNION ALL SELECT 1 FROM temp.sqlite_master WHERE name IN
         ('strict_v2_attempts', 'strict_v2_attempts__v16', 'strict_v2_one_live_attempt',
          'strict_v2_attempt_no_delete', 'strict_v2_attempt_no_replace',
          'strict_v2_attempt_identity_immutable') COLLATE NOCASE LIMIT 1`,
      )
      .get()
  )
    throw new Error('Strict v2 attempt migration name collision');
}

function rebuild(db: Database.Database): void {
  const dependentTriggers = db
    .prepare(
      `SELECT name, sql FROM main.sqlite_master
       WHERE type = 'trigger' AND tbl_name <> 'strict_v2_attempts'
       AND sql IS NOT NULL AND instr(lower(sql), 'strict_v2_attempts') > 0
       ORDER BY name`,
    )
    .all() as Array<{ name: string; sql: string }>;
  const temporaryTriggers = db
    .prepare(
      `SELECT 1 FROM temp.sqlite_master WHERE type = 'trigger'
       AND (tbl_name = 'strict_v2_attempts' OR instr(lower(sql), 'strict_v2_attempts') > 0) LIMIT 1`,
    )
    .get();
  if (temporaryTriggers) throw new Error('Temporary strict v2 attempt trigger collision');
  const temporaryViews = db
    .prepare(
      `SELECT 1 FROM temp.sqlite_master WHERE type = 'view'
       AND instr(lower(sql), 'strict_v2_attempts') > 0 LIMIT 1`,
    )
    .get();
  if (temporaryViews) throw new Error('Strict v2 attempt migration cannot rebuild temporary views');
  const dependentViews = db
    .prepare(
      `SELECT 1 FROM main.sqlite_master WHERE type = 'view'
       AND instr(lower(sql), 'strict_v2_attempts') > 0 LIMIT 1`,
    )
    .get();
  if (dependentViews) throw new Error('Strict v2 attempt migration cannot rebuild dependent views');
  for (const trigger of dependentTriggers)
    db.exec(`DROP TRIGGER main."${trigger.name.replaceAll('"', '""')}"`);
  db.exec(STRICT_V2_ATTEMPT_MIGRATION_SQL);
  for (const trigger of dependentTriggers) db.exec(trigger.sql);
}

/** Caller must hold the migration transaction and turn foreign keys off before beginning it. */
export function migrateStrictV2Attempts(db: Database.Database): void {
  assertOldSchema(db);
  if (db.pragma('foreign_keys', { simple: true }) !== 0)
    throw new Error('Strict v2 attempt rebuild requires foreign_keys OFF before the transaction');
  db.transaction(() => rebuild(db))();
}

/** Fresh installations can replace the still-empty v10 table with foreign keys enabled. */
export function migrateFreshStrictV2Attempts(db: Database.Database): void {
  assertOldSchema(db);
  if (db.prepare('SELECT 1 FROM main.strict_v2_attempts LIMIT 1').get())
    throw new Error('Fresh strict v2 attempt migration requires an empty table');
  db.transaction(() => rebuild(db))();
}
