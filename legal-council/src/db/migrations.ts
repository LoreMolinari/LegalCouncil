/** Migration runner: recorded versions are immutable and each migration is atomic. */

import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import {
  rejectMissingCapabilityMigration,
  rejectMissingParentProvenanceMigration,
  rejectMissingStrictMigrationBeforeLaterVersion,
} from './strict-migration-history.js';
import { foreignKeyViolationCounts } from './migration-foreign-keys.js';
import { adoptLegacySchema } from './legacy-schema-adoption.js';
import {
  DOCUMENT_SIDES_SQL,
  DOCUMENT_SIDES_VERSION,
  migrateDocumentSides,
} from './document-sides-migration.js';
import { MIGRATION_VERSION, migrationChecksum } from './schema.js';
import {
  FINAL_SCHEMA_SQL,
  FINAL_SCHEMA_VERSION,
  MIGRATIONS_TABLE_SQL,
  RETIRE_UNUSED_SCHEMA_SQL,
} from './final-schema.js';
import {
  applyStrictV2Schema,
  STRICT_V2_SCHEMA_SQL,
  STRICT_V2_SCHEMA_VERSION,
} from './strict-v2-schema.js';
import {
  STRICT_V2_SETTLEMENT_SQL,
  STRICT_V2_SETTLEMENT_VERSION,
} from './strict-v2-settlement-schema.js';
import {
  STRICT_V2_REFUSAL_SQL,
  STRICT_V2_REFUSAL_VERSION,
} from './strict-v2-refusal-provenance.js';
import {
  STRICT_V2_ACCEPTED_RECEIPT_SQL,
  STRICT_V2_ACCEPTED_RECEIPT_VERSION,
} from './strict-v2-accepted-receipt.js';
import {
  STRICT_V2_STARTUP_INTENT_SQL,
  STRICT_V2_STARTUP_INTENT_VERSION,
} from './strict-v2-startup-intent.js';
import {
  migrateFreshStrictV2Attempts,
  migrateStrictV2Attempts,
  STRICT_V2_ATTEMPT_MIGRATION_SQL,
  STRICT_V2_ATTEMPT_VERSION,
} from './strict-v2-attempt-migration.js';
import {
  STRICT_V2_CAPABILITY_SQL,
  STRICT_V2_CAPABILITY_VERSION,
} from './strict-v2-capability-migration.js';
import {
  STRICT_V2_PARENT_PROVENANCE_SQL,
  STRICT_V2_PARENT_PROVENANCE_VERSION,
} from './strict-v2-parent-provenance.js';
import {
  GENERATION_PRICING_EVIDENCE_SQL,
  GENERATION_PRICING_EVIDENCE_VERSION,
} from './generation-pricing-evidence-schema.js';
import { strictSchemaState, strictSchemaTables } from './strict-isolation-schema.js';

/** Result of a migration run. */
export interface MigrationResult {
  /** True when at least one version was applied by this call. */
  applied: boolean;
  /** Latest schema version known to this build. */
  version: number;
  checksum: string;
}

/** A recorded version: the checksum this build writes, and older checksums it still accepts. */
interface Checked {
  version: number;
  checksum: string;
  acceptedChecksums?: string[];
}

interface Migration extends Checked {
  /** Applies the change to a database created before this version. */
  up: (db: Database.Database) => void;
  /** Applies the change to a fresh database instead of `up`. Defaults to `up`. */
  fresh?: (db: Database.Database) => void;
  /** Table rebuilds need foreign keys off; they are re-enabled afterwards. */
  requiresForeignKeysOff?: boolean;
  /**
   * History check for this version: runs for every migration before any change, and again inside
   * the migration's transaction just before `up`. Throws on an inconsistent history.
   */
  precheck?: (db: Database.Database) => void;
}

/**
 * Checksum of the version-1 text that commit f2fa368 wrote (its documents vocabulary was changed in
 * place). Builds from f2fa368 to the previous revision recorded it, so databases they created carry
 * it; it is accepted so those databases open. The text itself is no longer in the code.
 */
const EDITED_BASE_CHECKSUM = '-36fd0221';

const BASE_VERSION: Checked = {
  version: MIGRATION_VERSION,
  checksum: migrationChecksum(),
  acceptedChecksums: [EDITED_BASE_CHECKSUM],
};

const FINAL_MIGRATION: Migration = {
  version: FINAL_SCHEMA_VERSION,
  checksum: sha256(FINAL_SCHEMA_SQL),
  up: adoptLegacySchema,
  fresh: (db) => db.exec(FINAL_SCHEMA_SQL),
  requiresForeignKeysOff: true,
};

const RETIRE_MIGRATION: Migration = {
  version: 9,
  checksum: sha256(RETIRE_UNUSED_SCHEMA_SQL),
  up: (db) => db.exec(RETIRE_UNUSED_SCHEMA_SQL),
};

const STRICT_V2_MIGRATION: Migration = {
  version: STRICT_V2_SCHEMA_VERSION,
  checksum: createHash('sha256').update(STRICT_V2_SCHEMA_SQL, 'utf8').digest('hex'),
  up: applyStrictV2Schema,
  precheck: rejectMissingStrictMigrationBeforeLaterVersion,
};

const DOCUMENT_SIDES_MIGRATION: Migration = {
  version: DOCUMENT_SIDES_VERSION,
  checksum: sha256(DOCUMENT_SIDES_SQL),
  up: migrateDocumentSides,
  requiresForeignKeysOff: true,
};

const MIGRATIONS: Migration[] = [
  FINAL_MIGRATION,
  RETIRE_MIGRATION,
  STRICT_V2_MIGRATION,
  DOCUMENT_SIDES_MIGRATION,
  {
    version: STRICT_V2_SETTLEMENT_VERSION,
    checksum: sha256(STRICT_V2_SETTLEMENT_SQL),
    up: (db) => db.exec(STRICT_V2_SETTLEMENT_SQL),
  },
  {
    version: STRICT_V2_REFUSAL_VERSION,
    checksum: sha256(STRICT_V2_REFUSAL_SQL),
    up: (db) => db.exec(STRICT_V2_REFUSAL_SQL),
    precheck: rejectMissingRefusalMigrationBeforeLaterVersion,
  },
  {
    version: STRICT_V2_ACCEPTED_RECEIPT_VERSION,
    checksum: sha256(STRICT_V2_ACCEPTED_RECEIPT_SQL),
    up: (db) => db.exec(STRICT_V2_ACCEPTED_RECEIPT_SQL),
    precheck: rejectMissingAcceptedMigrationBeforeLaterVersion,
  },
  {
    version: STRICT_V2_STARTUP_INTENT_VERSION,
    checksum: sha256(STRICT_V2_STARTUP_INTENT_SQL),
    up: (db) => db.exec(STRICT_V2_STARTUP_INTENT_SQL),
    precheck: rejectInvalidStartupIntentMigration,
  },
  {
    version: STRICT_V2_ATTEMPT_VERSION,
    checksum: sha256(STRICT_V2_ATTEMPT_MIGRATION_SQL),
    up: migrateStrictV2Attempts,
    fresh: migrateFreshStrictV2Attempts,
    requiresForeignKeysOff: true,
    precheck: rejectMissingAttemptMigrationBeforeLaterVersion,
  },
  {
    version: STRICT_V2_CAPABILITY_VERSION,
    checksum: sha256(STRICT_V2_CAPABILITY_SQL),
    up: (db) => db.exec(STRICT_V2_CAPABILITY_SQL),
    precheck: rejectMissingCapabilityMigration,
  },
  {
    version: STRICT_V2_PARENT_PROVENANCE_VERSION,
    checksum: sha256(STRICT_V2_PARENT_PROVENANCE_SQL),
    up: (db) => db.exec(STRICT_V2_PARENT_PROVENANCE_SQL),
    precheck: rejectMissingParentProvenanceMigration,
  },
  {
    version: GENERATION_PRICING_EVIDENCE_VERSION,
    checksum: sha256(GENERATION_PRICING_EVIDENCE_SQL),
    up: (db) => db.exec(GENERATION_PRICING_EVIDENCE_SQL),
  },
];

export const SCHEMA_VERSION = GENERATION_PRICING_EVIDENCE_VERSION;

/**
 * Apply pending migrations to the database.
 * Safe to call repeatedly: already-applied versions are skipped.
 */
export function applyMigrations(db: Database.Database): MigrationResult {
  db.exec(MIGRATIONS_TABLE_SQL);
  // Verify before changing anything: a mismatch must leave the database as it was.
  verifyRecorded(db, BASE_VERSION);
  for (const migration of MIGRATIONS) verifyRecorded(db, migration);
  for (const migration of MIGRATIONS) migration.precheck?.(db);
  rejectFutureMigration(db);

  let appliedNow = applyFreshInstall(db);
  for (const migration of MIGRATIONS) {
    if (runMigration(db, migration)) appliedNow = true;
  }

  const latest = MIGRATIONS[MIGRATIONS.length - 1];
  return { applied: appliedNow, version: latest.version, checksum: latest.checksum };
}

/**
 * Create the schema in an empty database: every version, in order, in one transaction. The
 * emptiness check and the change share an IMMEDIATE transaction, so a second process that opened
 * the file meanwhile sees it as taken. Returns true when this call created the schema.
 */
function applyFreshInstall(db: Database.Database): boolean {
  return db
    .transaction(() => {
      if (!isEmptyDatabase(db)) return false;
      for (const migration of MIGRATIONS) {
        (migration.fresh ?? migration.up)(db);
        recordMigration(db, migration);
      }
      return true;
    })
    .immediate();
}

/** No user table and no migration row: the file was just created. */
function isEmptyDatabase(db: Database.Database): boolean {
  const tables = db
    .prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations'",
    )
    .get() as { n: number };
  const rows = db.prepare('SELECT COUNT(*) AS n FROM _migrations').get() as { n: number };
  return tables.n === 0 && rows.n === 0;
}

/**
 * Apply one migration unless it is already recorded. The check and the change share an IMMEDIATE
 * transaction, so a second process opening the database at the same time waits for the write lock and
 * then sees the migration as applied. Returns true when this call applied it.
 */
function runMigration(db: Database.Database, migration: Migration): boolean {
  // Fast path without taking the write lock.
  if (recordedChecksum(db, migration.version) !== undefined) {
    verifyRecorded(db, migration);
    return false;
  }

  const foreignKeysWereOn = db.pragma('foreign_keys', { simple: true }) === 1;
  if (migration.requiresForeignKeysOff && foreignKeysWereOn) {
    db.pragma('foreign_keys = OFF');
  }
  try {
    return db
      .transaction(() => {
        if (recordedChecksum(db, migration.version) !== undefined) {
          verifyRecorded(db, migration);
          return false;
        }
        migration.precheck?.(db);
        // Older databases may already hold orphan rows (written with foreign keys off). Only
        // violations the migration itself adds are an error; existing ones must not lock users out.
        const before = migration.requiresForeignKeysOff ? foreignKeyViolationCounts(db) : undefined;
        migration.up(db);
        if (before) {
          const added = [...foreignKeyViolationCounts(db)]
            .filter(([group, count]) => count > (before.get(group) ?? 0))
            .map(([group]) => group);
          if (added.length > 0) {
            throw new Error(
              `Migration ${migration.version} added foreign key violation(s) in ${added.join(', ')}`,
            );
          }
        }
        recordMigration(db, migration);
        return true;
      })
      .immediate();
  } finally {
    if (migration.requiresForeignKeysOff && foreignKeysWereOn) {
      db.pragma('foreign_keys = ON');
    }
  }
}

function rejectMissingRefusalMigrationBeforeLaterVersion(db: Database.Database): void {
  const rows = db
    .prepare('SELECT version FROM _migrations WHERE version >= ?')
    .pluck()
    .all(STRICT_V2_REFUSAL_VERSION) as number[];
  if (
    !rows.includes(STRICT_V2_REFUSAL_VERSION) &&
    rows.some((version) => version > STRICT_V2_REFUSAL_VERSION)
  )
    throw new Error(
      'Inconsistent migration history: refusal provenance marker missing before later version',
    );
}

function rejectMissingAcceptedMigrationBeforeLaterVersion(db: Database.Database): void {
  const later = db
    .prepare('SELECT 1 FROM main._migrations WHERE version > ? LIMIT 1')
    .get(STRICT_V2_ACCEPTED_RECEIPT_VERSION);
  if (later && recordedChecksum(db, STRICT_V2_ACCEPTED_RECEIPT_VERSION) === undefined)
    throw new Error(
      'Inconsistent migration history: accepted provenance marker missing before later version',
    );
}

function rejectInvalidStartupIntentMigration(db: Database.Database): void {
  const recorded = recordedChecksum(db, STRICT_V2_STARTUP_INTENT_VERSION) !== undefined;
  const later = db
    .prepare('SELECT 1 FROM main._migrations WHERE version > ? LIMIT 1')
    .get(STRICT_V2_STARTUP_INTENT_VERSION);
  if (!recorded && later)
    throw new Error(
      'Inconsistent migration history: startup intent marker missing before later version',
    );
  if (
    recorded &&
    (strictSchemaState(db, strictSchemaTables(STRICT_V2_STARTUP_INTENT_SQL)) !== 'valid' ||
      db.prepare('PRAGMA main.foreign_key_check(strict_v2_startup_intents)').all().length > 0)
  )
    throw new Error('Strict v2 startup intent schema unavailable or invalid');
}

function rejectFutureMigration(db: Database.Database): void {
  const future = db
    .prepare('SELECT version FROM main._migrations WHERE version > ? ORDER BY version LIMIT 1')
    .get(SCHEMA_VERSION) as { version: number } | undefined;
  if (future) throw new Error(`Database migration ${future.version} is newer than this build`);
}

function rejectMissingAttemptMigrationBeforeLaterVersion(db: Database.Database): void {
  const later = db
    .prepare('SELECT 1 FROM main._migrations WHERE version > ? LIMIT 1')
    .get(STRICT_V2_ATTEMPT_VERSION);
  if (later && recordedChecksum(db, STRICT_V2_ATTEMPT_VERSION) === undefined)
    throw new Error('Inconsistent migration history: attempt marker missing before later version');
}

function recordMigration(db: Database.Database, migration: Migration): void {
  db.prepare('INSERT INTO _migrations (version, checksum) VALUES (?, ?)').run(
    migration.version,
    migration.checksum,
  );
}

function recordedChecksum(db: Database.Database, version: number): string | undefined {
  return (
    db.prepare('SELECT checksum FROM _migrations WHERE version = ?').get(version) as
      { checksum: string } | undefined
  )?.checksum;
}

function verifyRecorded(db: Database.Database, version: Checked): void {
  const existing = recordedChecksum(db, version.version);
  if (existing === undefined) return;
  if (existing !== version.checksum && !version.acceptedChecksums?.includes(existing)) {
    throw new Error(
      `Migration ${version.version} checksum mismatch: expected ${version.checksum}, got ${existing}`,
    );
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** Get the current migration version, or zero if none were applied. */
export function getCurrentVersion(db: Database.Database): number {
  const result = db.prepare('SELECT MAX(version) AS max_version FROM _migrations').get() as {
    max_version: number | null;
  };
  return result.max_version ?? 0;
}

/**
 * List all applied migrations.
 */
export function listMigrations(
  db: Database.Database,
): Array<{ version: number; applied_at: string; checksum: string }> {
  return db
    .prepare('SELECT version, applied_at, checksum FROM _migrations ORDER BY version')
    .all() as Array<{ version: number; applied_at: string; checksum: string }>;
}
