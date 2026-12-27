import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { strictSchemaState, strictSchemaTables } from './strict-isolation-schema.js';
import { canonicalJson, canonicalJsonSha256 } from './strict-v2-canonical.js';
import { assertStrictV2Transaction, strictV2Write } from './strict-v2-connection.js';
import {
  copyStrictV2Approval,
  findStrictV2Decision,
  type StrictV2Decision,
} from './strict-v2-decisions.js';

export const STRICT_V2_STARTUP_INTENT_VERSION = 15;
export const STRICT_V2_STARTUP_INTENT_SQL = `
CREATE TABLE strict_v2_startup_intents (
  root_id TEXT PRIMARY KEY REFERENCES strict_v2_roots(root_id),
  request_id TEXT NOT NULL,
  approval_json TEXT NOT NULL,
  approval_sha256 TEXT NOT NULL,
  nonce TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

type Approval = StrictV2Decision['approval'];
type Intent = { approval: Approval; nonce: string };
type Row = {
  request_id: string;
  approval_json: string;
  approval_sha256: string;
  nonce: string;
};

const tables = strictSchemaTables(STRICT_V2_STARTUP_INTENT_SQL);

function assertSchema(db: Database.Database): void {
  const marker = db
    .prepare('SELECT checksum FROM main._migrations WHERE version = ?')
    .get(STRICT_V2_STARTUP_INTENT_VERSION) as { checksum: string } | undefined;
  if (
    marker?.checksum !==
      createHash('sha256').update(STRICT_V2_STARTUP_INTENT_SQL).digest('hex').slice(0, 16) ||
    strictSchemaState(db, tables) !== 'valid' ||
    db
      .prepare(
        "SELECT 1 FROM temp.sqlite_master WHERE name = 'strict_v2_startup_intents' COLLATE NOCASE",
      )
      .get() ||
    db.prepare('PRAGMA main.foreign_key_check(strict_v2_startup_intents)').all().length > 0
  )
    throw new Error('Strict v2 startup intent schema unavailable or invalid');
}

function readIntent(db: Database.Database, rootId: string): Intent | null {
  assertSchema(db);
  const row = db
    .prepare(
      `SELECT request_id, approval_json, approval_sha256, nonce
       FROM main.strict_v2_startup_intents WHERE root_id = ?`,
    )
    .get(rootId) as Row | undefined;
  if (!row) return null;
  const approval = copyStrictV2Approval(JSON.parse(row.approval_json) as Approval);
  if (
    canonicalJson(approval) !== row.approval_json ||
    canonicalJsonSha256(approval) !== row.approval_sha256 ||
    approval.rootId !== rootId ||
    approval.requestId !== row.request_id ||
    !/^[0-9a-f-]{36}$/.test(row.nonce)
  )
    throw new Error('Invalid strict v2 startup intent');
  return { approval, nonce: row.nonce };
}

export function claimStrictV2StartupIntent(db: Database.Database, approval: Approval): string {
  const terms = copyStrictV2Approval(approval);
  return strictV2Write(db, () => {
    if (readIntent(db, terms.rootId)) throw new Error('Strict v2 startup outcome is unresolved');
    if (findStrictV2Decision(db, terms.rootId, terms.requestId))
      throw new Error('Strict v2 startup request already decided');
    const nonce = randomUUID();
    db.prepare(
      `INSERT INTO main.strict_v2_startup_intents
       (root_id, request_id, approval_json, approval_sha256, nonce, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      terms.rootId,
      terms.requestId,
      canonicalJson(terms),
      canonicalJsonSha256(terms),
      nonce,
      new Date().toISOString(),
    );
    return nonce;
  });
}

function assertStrictV2StartupIntent(
  db: Database.Database,
  approval: Approval,
  nonce: string | undefined,
): void {
  assertStrictV2Transaction(db);
  const intent = readIntent(db, approval.rootId);
  if (
    (intent &&
      (intent.nonce !== nonce || canonicalJson(intent.approval) !== canonicalJson(approval))) ||
    (!intent && nonce !== undefined)
  )
    throw new Error('Strict v2 startup intent mismatch');
}

export function clearStrictV2StartupIntent(
  db: Database.Database,
  approval: Approval,
  nonce?: string,
  exactOnly = false,
): void {
  assertStrictV2Transaction(db);
  const intent = readIntent(db, approval.rootId);
  if (!intent) return;
  if (
    canonicalJson(intent.approval) !== canonicalJson(approval) ||
    (nonce !== undefined && nonce !== intent.nonce)
  ) {
    if (exactOnly) return;
    throw new Error('Strict v2 startup intent mismatch');
  }
  db.prepare('DELETE FROM main.strict_v2_startup_intents WHERE root_id = ? AND nonce = ?').run(
    approval.rootId,
    intent.nonce,
  );
}

export function cancelStrictV2StartupIntent(
  db: Database.Database,
  approval: Approval,
  nonce: string,
): void {
  strictV2Write(db, () => clearStrictV2StartupIntent(db, approval, nonce));
}

function finishStrictV2StartupIntent<T>(
  db: Database.Database,
  approval: Approval,
  nonce: string | undefined,
  result: T,
): T {
  if (nonce) clearStrictV2StartupIntent(db, approval, nonce);
  return result;
}

export function withStrictV2StartupIntent<T>(
  db: Database.Database,
  approval: Approval,
  nonce: string | undefined,
  decide: () => T,
): T {
  assertStrictV2StartupIntent(db, approval, nonce);
  return finishStrictV2StartupIntent(db, approval, nonce, decide());
}
