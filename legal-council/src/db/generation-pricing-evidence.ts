import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { decodeCanonicalBlob } from './strict-v2-canonical.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';
import { strictSchemaState, strictSchemaTables } from './strict-isolation-schema.js';
import {
  GENERATION_PRICING_EVIDENCE_SQL,
  GENERATION_PRICING_EVIDENCE_VERSION,
} from './generation-pricing-evidence-schema.js';

export interface GenerationPricingEvidence {
  readonly rootId: string;
  readonly generation: number;
  readonly evidence: Readonly<Record<string, unknown>>;
}

const tables = strictSchemaTables(GENERATION_PRICING_EVIDENCE_SQL);
const triggers = [
  ...GENERATION_PRICING_EVIDENCE_SQL.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\bEND;/g),
].map((match) => ({ name: match[1], sql: match[0].slice(0, -1) }));
const checksum = createHash('sha256')
  .update(GENERATION_PRICING_EVIDENCE_SQL)
  .digest('hex')
  .slice(0, 16);

export function assertGenerationPricingEvidenceSchema(db: Database.Database): void {
  const marker = db
    .prepare('SELECT checksum FROM main._migrations WHERE version = ?')
    .get(GENERATION_PRICING_EVIDENCE_VERSION) as { checksum: string } | undefined;
  if (
    marker?.checksum !== checksum ||
    strictSchemaState(db, tables) !== 'valid' ||
    triggers.some(({ name, sql }) => {
      const row = db
        .prepare('SELECT type, sql FROM main.sqlite_master WHERE name = ?')
        .get(name) as { type: string; sql: string | null } | undefined;
      return row?.type !== 'trigger' || row.sql !== sql;
    }) ||
    db
      .prepare(
        `SELECT 1 FROM main.sqlite_master
         WHERE tbl_name = 'strict_v2_generation_pricing_evidence' COLLATE NOCASE
           AND ((type = 'trigger' AND name NOT IN (SELECT value FROM json_each(?)))
             OR (type = 'index' AND sql IS NOT NULL))
         LIMIT 1`,
      )
      .get(JSON.stringify(triggers.map(({ name }) => name))) ||
    db
      .prepare(
        `SELECT 1 FROM temp.sqlite_master
         WHERE name = 'strict_v2_generation_pricing_evidence' COLLATE NOCASE
            OR (type = 'trigger' AND tbl_name = 'strict_v2_generation_pricing_evidence' COLLATE NOCASE)
         LIMIT 1`,
      )
      .get() ||
    db.prepare('PRAGMA main.foreign_key_check(strict_v2_generation_pricing_evidence)').all()
      .length > 0
  )
    throw new Error('Generation pricing evidence schema unavailable or invalid');
}

function assertIdentity(rootId: string, generation: number): void {
  if (
    typeof rootId !== 'string' ||
    rootId.length === 0 ||
    !Number.isSafeInteger(generation) ||
    generation <= 0
  )
    throw new Error('Invalid generation pricing evidence identity');
}

function assertEvidence(value: unknown): asserts value is Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid generation pricing evidence');
}

/** Caller owns the strict immediate transaction and any related generation writes. */
export function recordGenerationPricingEvidence(
  db: Database.Database,
  record: GenerationPricingEvidence,
): void {
  assertStrictV2Transaction(db);
  assertGenerationPricingEvidenceSchema(db);
  assertIdentity(record.rootId, record.generation);
  assertEvidence(record.evidence);
  const encoded = strictV2Encode(record.evidence);
  db.prepare(
    `INSERT INTO main.strict_v2_generation_pricing_evidence
     (root_id, generation, evidence_bytes, evidence_sha256) VALUES (?, ?, ?, ?)`,
  ).run(record.rootId, record.generation, Buffer.from(encoded.json, 'utf8'), encoded.sha256);
}

/** Returns detached, integrity-checked evidence, or undefined when no record exists. */
export function findGenerationPricingEvidence(
  db: Database.Database,
  rootId: string,
  generation: number,
): GenerationPricingEvidence | undefined {
  assertIdentity(rootId, generation);
  assertGenerationPricingEvidenceSchema(db);
  const row = db
    .prepare(
      `SELECT evidence_bytes, evidence_sha256 FROM main.strict_v2_generation_pricing_evidence
       WHERE root_id = ? AND generation = ?`,
    )
    .get(rootId, generation) as { evidence_bytes: unknown; evidence_sha256: unknown } | undefined;
  if (!row) return undefined;
  const evidence = decodeCanonicalBlob(row.evidence_bytes, row.evidence_sha256);
  assertEvidence(evidence);
  return { rootId, generation, evidence };
}
