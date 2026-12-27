import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import {
  GENERATION_PRICING_EVIDENCE_SQL,
  GENERATION_PRICING_EVIDENCE_VERSION,
} from './generation-pricing-evidence-schema.js';
import { schemaErrorMeansUnsafe } from './strict-isolation-errors.js';
import { strictSchemaState, strictSchemaTables } from './strict-isolation-schema.js';
import { STRICT_V2_ATTEMPT_VERSION } from './strict-v2-attempt-migration.js';
import {
  STRICT_V2_CAPABILITY_CHECKSUM,
  STRICT_V2_CAPABILITY_PROTECTIONS,
  STRICT_V2_CAPABILITY_TABLES,
  STRICT_V2_CAPABILITY_VERSION,
} from './strict-v2-capability-migration.js';
import {
  STRICT_V2_PARENT_PROVENANCE_CHECKSUM,
  STRICT_V2_PARENT_PROVENANCE_PROTECTIONS,
  STRICT_V2_PARENT_PROVENANCE_TABLES,
  STRICT_V2_PARENT_PROVENANCE_VERSION,
} from './strict-v2-parent-provenance.js';
import { STRICT_V2_SCHEMA_SQL, STRICT_V2_SCHEMA_VERSION } from './strict-v2-schema.js';

interface SchemaDefinition {
  name: string;
  sql: string;
}

export interface StrictV2Version16Expectations {
  checksum: string;
  tables: readonly SchemaDefinition[];
  protections: readonly SchemaDefinition[];
}

const version10Tables = strictSchemaTables(STRICT_V2_SCHEMA_SQL);
const version10Protections = [
  ...STRICT_V2_SCHEMA_SQL.matchAll(/CREATE (?:UNIQUE )?INDEX (\w+)[\s\S]*?;/g),
  ...STRICT_V2_SCHEMA_SQL.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\bEND;/g),
].map((match) => ({ name: match[1], sql: match[0].slice(0, -1) }));
const version10Checksum = createHash('sha256').update(STRICT_V2_SCHEMA_SQL).digest('hex');
const version19Tables = strictSchemaTables(GENERATION_PRICING_EVIDENCE_SQL);
const version19Protections = [
  ...GENERATION_PRICING_EVIDENCE_SQL.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\bEND;/g),
].map((match) => ({ name: match[1], sql: match[0].slice(0, -1) }));
const version19Checksum = createHash('sha256')
  .update(GENERATION_PRICING_EVIDENCE_SQL)
  .digest('hex')
  .slice(0, 16);

function definitionsValid(
  definitions: readonly SchemaDefinition[],
  baseline: readonly SchemaDefinition[],
  pattern: RegExp,
): boolean {
  return (
    definitions.length >= baseline.length &&
    new Set(definitions.map(({ name }) => name)).size === definitions.length &&
    baseline.every(({ name }) => definitions.some((definition) => definition.name === name)) &&
    definitions.every(({ name, sql }) => pattern.exec(sql)?.[1] === name)
  );
}

function assertExpectations(version16: StrictV2Version16Expectations): void {
  const invalid = () => new Error('Strict v2 versioned schema unavailable or invalid');
  if (
    !/^[0-9a-f]{16}$/.test(version16.checksum) ||
    !definitionsValid(version16.tables, version10Tables, /^CREATE TABLE "?(\w+)"? \(/) ||
    !definitionsValid(
      version16.protections,
      version10Protections,
      /^CREATE (?:UNIQUE )?(?:INDEX|TRIGGER) (\w+)\b/,
    )
  )
    throw invalid();
}

function schemaVersion(
  db: Database.Database,
  version16: StrictV2Version16Expectations,
): 10 | 16 | 17 | 18 {
  const markers = db
    .prepare(
      `SELECT version, checksum, typeof(version) AS version_type, typeof(checksum) AS checksum_type
         FROM main._migrations`,
    )
    .all() as {
    version: number;
    checksum: unknown;
    version_type: string;
    checksum_type: string;
  }[];
  const base = markers.filter((marker) => marker.version === STRICT_V2_SCHEMA_VERSION);
  const upgraded = markers.filter((marker) => marker.version === STRICT_V2_ATTEMPT_VERSION);
  const capability = markers.filter((marker) => marker.version === STRICT_V2_CAPABILITY_VERSION);
  const parent = markers.filter((marker) => marker.version === STRICT_V2_PARENT_PROVENANCE_VERSION);
  const pricing = markers.filter(
    (marker) => marker.version === GENERATION_PRICING_EVIDENCE_VERSION,
  );
  if (
    markers.some(
      (marker) =>
        marker.version_type !== 'integer' ||
        !Number.isSafeInteger(marker.version) ||
        marker.version > GENERATION_PRICING_EVIDENCE_VERSION,
    ) ||
    base.length !== 1 ||
    base[0].version_type !== 'integer' ||
    base[0].checksum_type !== 'text' ||
    base[0].checksum !== version10Checksum ||
    upgraded.length > 1 ||
    upgraded.some(
      (marker) =>
        marker.version_type !== 'integer' ||
        marker.checksum_type !== 'text' ||
        marker.checksum !== version16.checksum,
    ) ||
    capability.length > 1 ||
    capability.some(
      (marker) =>
        marker.checksum_type !== 'text' || marker.checksum !== STRICT_V2_CAPABILITY_CHECKSUM,
    ) ||
    (capability.length === 1 && upgraded.length !== 1) ||
    parent.length > 1 ||
    parent.some(
      (marker) =>
        marker.checksum_type !== 'text' || marker.checksum !== STRICT_V2_PARENT_PROVENANCE_CHECKSUM,
    ) ||
    (parent.length === 1 && capability.length !== 1) ||
    invalidPricingMarkers(pricing, parent.length)
  )
    throw new Error('Strict v2 versioned schema unavailable or invalid');
  return parent.length === 1 ? 18 : capability.length === 1 ? 17 : upgraded.length === 1 ? 16 : 10;
}

function invalidPricingMarkers(
  pricing: { checksum_type: string; checksum: unknown }[],
  parentCount: number,
): boolean {
  return (
    pricing.length > 1 ||
    pricing.some(
      (marker) => marker.checksum_type !== 'text' || marker.checksum !== version19Checksum,
    ) ||
    (pricing.length === 1 && parentCount !== 1)
  );
}

function hasUnexpectedPricingObjects(db: Database.Database): boolean {
  return (
    Boolean(
      db
        .prepare(
          `SELECT 1 FROM main.sqlite_master
           WHERE tbl_name = 'strict_v2_generation_pricing_evidence' COLLATE NOCASE
             AND ((type = 'trigger' AND name NOT IN (SELECT value FROM json_each(?)))
               OR (type = 'index' AND sql IS NOT NULL))
           LIMIT 1`,
        )
        .get(JSON.stringify(version19Protections.map(({ name }) => name))),
    ) ||
    Boolean(
      db
        .prepare(
          `SELECT 1 FROM temp.sqlite_master
           WHERE type = 'trigger'
             AND tbl_name = 'strict_v2_generation_pricing_evidence' COLLATE NOCASE
           LIMIT 1`,
        )
        .get(),
    )
  );
}

/**
 * The caller must keep this check and any dependent write in the same transaction.
 * The injected v16 definitions are the complete expected v10 family after migration.
 */
export function assertStrictV2VersionedSchema(
  db: Database.Database,
  version16: StrictV2Version16Expectations,
): 10 | 16 | 17 | 18 {
  const invalid = () => new Error('Strict v2 versioned schema unavailable or invalid');
  try {
    assertExpectations(version16);
    const version = schemaVersion(db, version16);
    const hasVersion19 = Boolean(
      db
        .prepare('SELECT 1 FROM main._migrations WHERE version = ?')
        .get(GENERATION_PRICING_EVIDENCE_VERSION),
    );
    const tables = version === 10 ? version10Tables : version16.tables;
    const protections = version === 10 ? version10Protections : version16.protections;
    const expectedTables = [
      ...tables,
      ...(version >= 17 ? STRICT_V2_CAPABILITY_TABLES : []),
      ...(version === 18 ? STRICT_V2_PARENT_PROVENANCE_TABLES : []),
      ...(hasVersion19 ? version19Tables : []),
    ];
    const expectedProtections = [
      ...protections,
      ...(version >= 17 ? STRICT_V2_CAPABILITY_PROTECTIONS : []),
      ...(version === 18 ? STRICT_V2_PARENT_PROVENANCE_PROTECTIONS : []),
      ...(hasVersion19 ? version19Protections : []),
    ];
    if (
      strictSchemaState(db, expectedTables) !== 'valid' ||
      (version < 17 && strictSchemaState(db, STRICT_V2_CAPABILITY_TABLES) !== 'absent') ||
      (version < 18 && strictSchemaState(db, STRICT_V2_PARENT_PROVENANCE_TABLES) !== 'absent') ||
      (!hasVersion19 && strictSchemaState(db, version19Tables) !== 'absent') ||
      (hasVersion19 && hasUnexpectedPricingObjects(db)) ||
      [
        ...STRICT_V2_CAPABILITY_TABLES,
        ...STRICT_V2_PARENT_PROVENANCE_TABLES,
        ...version19Tables,
      ].some(({ name }) =>
        db.prepare('SELECT 1 FROM temp.sqlite_master WHERE name = ? COLLATE NOCASE').get(name),
      ) ||
      expectedProtections.some(({ name, sql }) => {
        const row = db
          .prepare('SELECT type, sql FROM main.sqlite_master WHERE name = ?')
          .get(name) as { type: string; sql: string | null } | undefined;
        const type = sql.startsWith('CREATE TRIGGER ') ? 'trigger' : 'index';
        return row?.type !== type || row.sql !== sql;
      }) ||
      expectedTables.some(
        ({ name }) => db.prepare(`PRAGMA main.foreign_key_check(${name})`).all().length,
      )
    )
      throw invalid();
    return version;
  } catch (error) {
    if (schemaErrorMeansUnsafe(error)) throw invalid();
    throw error;
  }
}
