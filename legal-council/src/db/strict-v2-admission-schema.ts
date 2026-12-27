import type Database from 'better-sqlite3';
import { canonicalJson, canonicalJsonSha256 } from './strict-v2-canonical.js';
import type { StrictV2Decision } from './strict-v2-decisions.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from './strict-v2-attempt-migration.js';
import { assertStrictV2VersionedSchema } from './strict-v2-versioned-schema.js';

export function assertAdmissionSchema(db: Database.Database): void {
  try {
    assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS);
  } catch {
    throw new Error('Strict v2 admission schema unavailable or invalid');
  }
}

export function insertExperimentalReceipt(db: Database.Database, receipt: StrictV2Decision): void {
  const terms = receipt.approval;
  db.prepare(
    `INSERT INTO strict_v2_resume_decisions
     (root_id, request_id, approval_bytes, approval_sha256, decision, code, receipt_bytes,
      receipt_sha256, generation, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    terms.rootId,
    terms.requestId,
    Buffer.from(canonicalJson(terms)),
    canonicalJsonSha256(terms),
    receipt.decision,
    receipt.code,
    Buffer.from(canonicalJson(receipt)),
    canonicalJsonSha256(receipt),
    receipt.generation,
    receipt.decidedAt,
  );
}
