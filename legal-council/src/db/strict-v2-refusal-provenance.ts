import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { strictSchemaState, strictSchemaTables } from './strict-isolation-schema.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';
import {
  findStrictV2Decision,
  recordStrictV2Decision,
  type StrictV2Decision,
} from './strict-v2-decisions.js';
import { canonicalJsonSha256 } from './strict-v2-canonical.js';

export const STRICT_V2_REFUSAL_VERSION = 13;
export const STRICT_V2_REFUSAL_SQL = `
CREATE TABLE strict_v2_refusal_provenance (
  root_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  receipt_sha256 TEXT NOT NULL CHECK (length(receipt_sha256) = 64 AND receipt_sha256 NOT GLOB '*[^0-9a-f]*'),
  PRIMARY KEY (root_id, request_id),
  FOREIGN KEY (root_id, request_id) REFERENCES strict_v2_resume_decisions(root_id, request_id)
);
CREATE TRIGGER strict_v2_refusal_provenance_no_update BEFORE UPDATE ON strict_v2_refusal_provenance
BEGIN SELECT RAISE(ABORT, 'strict v2 refusal provenance is append-only'); END;
CREATE TRIGGER strict_v2_refusal_provenance_no_delete BEFORE DELETE ON strict_v2_refusal_provenance
BEGIN SELECT RAISE(ABORT, 'strict v2 refusal provenance is append-only'); END;
CREATE TRIGGER strict_v2_refusal_provenance_no_replace BEFORE INSERT ON strict_v2_refusal_provenance
WHEN EXISTS (SELECT 1 FROM strict_v2_refusal_provenance WHERE root_id = NEW.root_id AND request_id = NEW.request_id)
BEGIN SELECT RAISE(ABORT, 'strict v2 refusal provenance already exists'); END;
`;

const tables = strictSchemaTables(STRICT_V2_REFUSAL_SQL);
const triggers = [...STRICT_V2_REFUSAL_SQL.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\bEND;/g)].map(
  (match) => ({ name: match[1], sql: match[0].slice(0, -1) }),
);

function assertNoContradictoryAcceptance(
  db: Database.Database,
  rootId: string,
  requestId: string,
): void {
  if (
    db
      .prepare(
        'SELECT 1 FROM main.strict_v2_accepted_provenance WHERE root_id = ? AND request_id = ?',
      )
      .get(rootId, requestId)
  )
    throw new Error('Contradictory strict v2 admission provenance');
}

export function assertStrictV2RefusalSchema(db: Database.Database): void {
  const marker = db
    .prepare('SELECT checksum FROM main._migrations WHERE version = ?')
    .get(STRICT_V2_REFUSAL_VERSION) as { checksum: string } | undefined;
  if (
    db
      .prepare(
        `SELECT 1 FROM temp.sqlite_master
         WHERE name COLLATE NOCASE IN ('strict_v2_resume_decisions', 'strict_v2_refusal_provenance')
         LIMIT 1`,
      )
      .get() ||
    marker?.checksum !==
      createHash('sha256').update(STRICT_V2_REFUSAL_SQL).digest('hex').slice(0, 16) ||
    strictSchemaState(db, tables) !== 'valid' ||
    triggers.some(({ name, sql }) => {
      const row = db.prepare('SELECT sql FROM main.sqlite_master WHERE name = ?').get(name) as
        { sql: string | null } | undefined;
      return row?.sql !== sql;
    }) ||
    db.prepare('PRAGMA main.foreign_key_check(strict_v2_refusal_provenance)').all().length > 0
  )
    throw new Error('Strict v2 refusal provenance schema unavailable or invalid');
}

function isSupportedRefusal(receipt: StrictV2Decision): boolean {
  return (
    receipt.decision === 'rejected' &&
    receipt.generation === null &&
    ['admission_unavailable', 'stale_preview', 'invalid_eligibility', 'budget_exceeded'].includes(
      receipt.code,
    )
  );
}

export function recordStrictV2ProvenancedRefusal(
  db: Database.Database,
  receipt: StrictV2Decision,
): StrictV2Decision {
  assertStrictV2Transaction(db);
  assertStrictV2RefusalSchema(db);
  assertNoContradictoryAcceptance(db, receipt.approval.rootId, receipt.approval.requestId);
  if (findStrictV2Decision(db, receipt.approval.rootId, receipt.approval.requestId))
    throw new Error('Strict v2 refusal provenance cannot backfill a decision');
  if (!isSupportedRefusal(receipt)) throw new Error('Invalid strict v2 refusal provenance');
  const recorded = recordStrictV2Decision(db, receipt);
  assertStrictV2Transaction(db);
  assertStrictV2RefusalSchema(db);
  assertNoContradictoryAcceptance(db, receipt.approval.rootId, receipt.approval.requestId);
  if (
    canonicalJsonSha256(
      findStrictV2Decision(db, receipt.approval.rootId, receipt.approval.requestId),
    ) !== canonicalJsonSha256(recorded)
  )
    throw new Error('Invalid strict v2 refusal provenance');
  db.prepare(
    `INSERT INTO main.strict_v2_refusal_provenance (root_id, request_id, receipt_sha256)
     VALUES (?, ?, ?)`,
  ).run(receipt.approval.rootId, receipt.approval.requestId, canonicalJsonSha256(recorded));
  assertStrictV2Transaction(db);
  assertStrictV2RefusalProvenance(db, recorded);
  if (
    canonicalJsonSha256(
      findStrictV2Decision(db, receipt.approval.rootId, receipt.approval.requestId),
    ) !== canonicalJsonSha256(recorded)
  )
    throw new Error('Invalid strict v2 refusal provenance');
  return recorded;
}

export function assertStrictV2RefusalProvenance(
  db: Database.Database,
  receipt: StrictV2Decision,
): void {
  assertStrictV2RefusalSchema(db);
  assertNoContradictoryAcceptance(db, receipt.approval.rootId, receipt.approval.requestId);
  const row = db
    .prepare(
      'SELECT receipt_sha256 FROM main.strict_v2_refusal_provenance WHERE root_id = ? AND request_id = ?',
    )
    .get(receipt.approval.rootId, receipt.approval.requestId) as
    { receipt_sha256: string } | undefined;
  if (!isSupportedRefusal(receipt) || row?.receipt_sha256 !== canonicalJsonSha256(receipt))
    throw new Error('Resume decision lacks production refusal provenance');
}
