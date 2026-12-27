import type Database from 'better-sqlite3';
import { schemaErrorMeansUnsafe } from './strict-isolation-errors.js';
import { strictSchemaState, strictSchemaTables } from './strict-isolation-schema.js';
import { STRICT_SCHEMA_V1_SQL } from './strict-v1-schema-definition.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from './strict-v2-attempt-migration.js';
import { STRICT_V2_SCHEMA_SQL, STRICT_V2_SCHEMA_VERSION } from './strict-v2-schema.js';
import { assertStrictV2VersionedSchema } from './strict-v2-versioned-schema.js';

const TABLES = strictSchemaTables(STRICT_V2_SCHEMA_SQL);
const PROTOTYPE_TABLES = strictSchemaTables(STRICT_SCHEMA_V1_SQL);

/** Treat parent and outcome links as an undirected graph. Malformed rows may connect families at
 * arbitrary depth (including through outcome IDs that are not runs). UNION deduplicates IDs, so
 * cycles terminate. Bind the seed IDs as one JSON array. */
export const RUN_FAMILY_CTE = `WITH RECURSIVE family(id) AS (
        SELECT value FROM json_each(?)
        UNION SELECT r.id FROM main.runs r JOIN family f ON r.parent_run_id = f.id
        UNION SELECT r.parent_run_id FROM main.runs r JOIN family f ON r.id = f.id
          WHERE r.parent_run_id IS NOT NULL
        UNION SELECT o.id FROM main.run_outcomes o JOIN family f ON o.run_id = f.id
        UNION SELECT o.run_id FROM main.run_outcomes o JOIN family f ON o.id = f.id
      )`;

/** Legacy recovery must not touch any run referenced by strict protocol records. A partial schema
 * or an unlinked receipt is treated as globally unsafe: ownership cannot be established.
 * Strict records are intentionally not recovered here: old prototype attempts can contain
 * placeholder PIDs, so ESRCH does not prove the actual worker died. A future strict recovery must
 * establish authentic worker provenance, recheck PID and generation under an immediate write lock,
 * fence the attempt and settle the root atomically, and preserve calls and checkpoints. Live,
 * unknown or reused PIDs retain the reservation; dispatched ambiguity is never retry permission. */
export function hasStrictRecoveryRecords(
  db: Database.Database,
  ids: string | readonly string[],
): boolean {
  try {
    return checkStrictRecoveryRecords(db, typeof ids === 'string' ? [ids] : ids);
  } catch (error) {
    if (schemaErrorMeansUnsafe(error)) return true;
    throw error;
  }
}

function checkStrictRecoveryRecords(db: Database.Database, ids: readonly string[]): boolean {
  return hasStrictV2RecoveryRecords(db, ids) || hasPrototypeStrictRecords(db, ids);
}

/** Prototype strict records reachable from the IDs, or a partial prototype schema. Callers that
 * write must hold their immediate transaction from this check through the mutation. */
export function hasPrototypeStrictRecords(db: Database.Database, ids: readonly string[]): boolean {
  try {
    return checkPrototypeRecords(db, ids);
  } catch (error) {
    if (schemaErrorMeansUnsafe(error)) return true;
    throw error;
  }
}

function checkPrototypeRecords(db: Database.Database, ids: readonly string[]): boolean {
  const schema = strictSchemaState(db, PROTOTYPE_TABLES);
  if (schema === 'absent') return false;
  if (schema === 'unsafe') return true;
  const family = db
    .prepare(
      `${RUN_FAMILY_CTE}, strict_ids(id) AS (
        SELECT root_id FROM main.strict_runs
        UNION SELECT root_id FROM main.strict_attempts
        UNION SELECT root_id FROM main.strict_checkpoints
        UNION SELECT child_id FROM main.strict_checkpoints
        UNION SELECT root_id FROM main.strict_calls
        UNION SELECT child_id FROM main.strict_calls
        UNION SELECT root_id FROM main.strict_resume_requests
      ) SELECT 1 FROM family JOIN strict_ids USING (id) LIMIT 1`,
    )
    .get(JSON.stringify(ids));
  if (family) return true;
  return !!db
    .prepare(
      `SELECT 1 FROM main.strict_call_receipts receipt
    LEFT JOIN main.strict_calls c ON c.call_id = receipt.call_id
    WHERE c.call_id IS NULL LIMIT 1`,
    )
    .get();
}

/** Pre-v10 databases may legitimately lack these tables. A recorded v10 cannot: losing
 * every table is just as unsafe as a partial schema. We cannot detect a lost marker too. */
function migratedV2SchemaIsMissing(db: Database.Database): boolean {
  const marker = db
    .prepare("SELECT type FROM main.sqlite_master WHERE name = '_migrations'")
    .get() as { type: string } | undefined;
  if (!marker) return false;
  if (marker.type !== 'table') return true;
  return !!db
    .prepare('SELECT 1 FROM main._migrations WHERE version >= ? LIMIT 1')
    .get(STRICT_V2_SCHEMA_VERSION);
}

/** Treat partial schema and foreign-key corruption as globally unsafe. This is isolation for
 * current writers, not protection from older binaries or direct database/schema modification. */
export function hasStrictV2RecoveryRecords(
  db: Database.Database,
  ids: string | readonly string[],
): boolean {
  try {
    return checkStrictV2RecoveryRecords(db, typeof ids === 'string' ? [ids] : ids);
  } catch (error) {
    if (schemaErrorMeansUnsafe(error)) return true;
    throw error;
  }
}

function strictV2SchemaAbsent(db: Database.Database): boolean {
  return (
    strictSchemaState(db, TABLES) === 'absent' &&
    strictSchemaState(db, STRICT_V2_VERSION16_EXPECTATIONS.tables) === 'absent'
  );
}

/** A partial, altered or lost v2 schema. Ownership of its evidence cannot be established. */
export function strictV2SchemaIsUnsafe(db: Database.Database): boolean {
  try {
    if (strictV2SchemaAbsent(db)) return migratedV2SchemaIsMissing(db);
    assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS);
    return false;
  } catch (error) {
    if (
      schemaErrorMeansUnsafe(error) ||
      (error instanceof Error &&
        error.message === 'Strict v2 versioned schema unavailable or invalid')
    )
      return true;
    throw error;
  }
}

function checkStrictV2RecoveryRecords(db: Database.Database, ids: readonly string[]): boolean {
  if (strictV2SchemaIsUnsafe(db)) return true;
  if (strictV2SchemaAbsent(db)) return false;
  return !!db
    .prepare(
      `${RUN_FAMILY_CTE}, strict_ids(id) AS (
        SELECT root_id FROM main.strict_v2_roots
        UNION SELECT root_id FROM main.strict_v2_attempts
        UNION SELECT root_id FROM main.strict_v2_checkpoints
        UNION SELECT child_id FROM main.strict_v2_checkpoints
        UNION SELECT root_id FROM main.strict_v2_journal
        UNION SELECT child_id FROM main.strict_v2_journal WHERE child_id IS NOT NULL
        UNION SELECT root_id FROM main.strict_v2_operation_receipts
        UNION SELECT root_id FROM main.strict_v2_call_receipts
        UNION SELECT child_id FROM main.strict_v2_call_receipts
        UNION SELECT root_id FROM main.strict_v2_resume_decisions
      ) SELECT 1 FROM family JOIN strict_ids USING (id) LIMIT 1`,
    )
    .get(JSON.stringify(ids));
}
