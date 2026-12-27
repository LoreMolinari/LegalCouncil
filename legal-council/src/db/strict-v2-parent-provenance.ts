import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { strictSchemaState, strictSchemaTables } from './strict-isolation-schema.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';
import { assertStrictV2ParentClaim, type StrictV2ParentClaim } from './strict-v2-parent-claim.js';

export const STRICT_V2_PARENT_PROVENANCE_VERSION = 18;
export const STRICT_V2_PARENT_PROVENANCE_SQL = `
CREATE TABLE strict_v2_parent_provenance (
  root_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation > 1),
  request_id TEXT NOT NULL CHECK (length(request_id) > 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  PRIMARY KEY (root_id, generation),
  FOREIGN KEY (root_id, generation) REFERENCES strict_v2_spawn_capabilities(root_id, generation)
);
CREATE TRIGGER strict_v2_parent_provenance_no_update BEFORE UPDATE ON strict_v2_parent_provenance
BEGIN SELECT RAISE(ABORT, 'strict v2 parent provenance is append-only'); END;
CREATE TRIGGER strict_v2_parent_provenance_no_delete BEFORE DELETE ON strict_v2_parent_provenance
BEGIN SELECT RAISE(ABORT, 'strict v2 parent provenance is append-only'); END;
CREATE TRIGGER strict_v2_parent_provenance_no_replace BEFORE INSERT ON strict_v2_parent_provenance
WHEN EXISTS (SELECT 1 FROM strict_v2_parent_provenance
  WHERE root_id = NEW.root_id AND generation = NEW.generation)
BEGIN SELECT RAISE(ABORT, 'strict v2 parent provenance already exists'); END;
`;

export const STRICT_V2_PARENT_PROVENANCE_CHECKSUM = createHash('sha256')
  .update(STRICT_V2_PARENT_PROVENANCE_SQL)
  .digest('hex')
  .slice(0, 16);
export const STRICT_V2_PARENT_PROVENANCE_TABLES: readonly { name: string; sql: string }[] =
  strictSchemaTables(STRICT_V2_PARENT_PROVENANCE_SQL);
export const STRICT_V2_PARENT_PROVENANCE_PROTECTIONS = [
  ...STRICT_V2_PARENT_PROVENANCE_SQL.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\bEND;/g),
].map((match) => ({ name: match[1], sql: match[0].slice(0, -1) }));

export function assertStrictV2ParentProvenanceSchema(db: Database.Database): void {
  const marker = db
    .prepare('SELECT checksum FROM main._migrations WHERE version = ?')
    .get(STRICT_V2_PARENT_PROVENANCE_VERSION) as { checksum: string } | undefined;
  if (
    marker?.checksum !== STRICT_V2_PARENT_PROVENANCE_CHECKSUM ||
    strictSchemaState(db, STRICT_V2_PARENT_PROVENANCE_TABLES) !== 'valid' ||
    STRICT_V2_PARENT_PROVENANCE_PROTECTIONS.some(({ name, sql }) => {
      const row = db
        .prepare('SELECT type, sql FROM main.sqlite_master WHERE name = ?')
        .get(name) as { type: string; sql: string | null } | undefined;
      return row?.type !== 'trigger' || row.sql !== sql;
    }) ||
    db
      .prepare(
        "SELECT 1 FROM temp.sqlite_master WHERE name = 'strict_v2_parent_provenance' COLLATE NOCASE",
      )
      .get() ||
    db.prepare('PRAGMA main.foreign_key_check(strict_v2_parent_provenance)').all().length > 0
  )
    throw new Error('Strict v2 parent provenance schema unavailable or invalid');
}

export function recordStrictV2ParentProvenance(
  db: Database.Database,
  rootId: string,
  generation: number,
  requestId: string,
  createdAt: string,
  claim: StrictV2ParentClaim,
): void {
  assertStrictV2Transaction(db);
  assertStrictV2ParentProvenanceSchema(db);
  assertStrictV2ParentClaim(claim, db, rootId);
  db.prepare(
    `INSERT INTO main.strict_v2_parent_provenance (root_id, generation, request_id, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(rootId, generation, requestId, createdAt);
  assertStrictV2ParentClaim(claim, db, rootId);
}
