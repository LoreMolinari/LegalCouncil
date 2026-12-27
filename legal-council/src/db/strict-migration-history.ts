import type Database from 'better-sqlite3';
import { STRICT_V2_CAPABILITY_VERSION } from './strict-v2-capability-migration.js';
import { STRICT_V2_PARENT_PROVENANCE_VERSION } from './strict-v2-parent-provenance.js';
import { STRICT_V2_SCHEMA_VERSION } from './strict-v2-schema.js';

/** A later marker is evidence v10 may have existed; never recreate missing evidence. */
export function rejectMissingStrictMigrationBeforeLaterVersion(db: Database.Database): void {
  const rows = db
    .prepare('SELECT version FROM _migrations WHERE version >= ?')
    .pluck()
    .all(STRICT_V2_SCHEMA_VERSION) as number[];
  if (!rows.includes(STRICT_V2_SCHEMA_VERSION) && rows.some((v) => v > STRICT_V2_SCHEMA_VERSION)) {
    throw new Error(
      'Inconsistent migration history: strict v2 marker missing before later version',
    );
  }
}

export function rejectMissingCapabilityMigration(db: Database.Database): void {
  const rows = db
    .prepare('SELECT version FROM main._migrations WHERE version >= ?')
    .pluck()
    .all(STRICT_V2_CAPABILITY_VERSION) as number[];
  if (
    !rows.includes(STRICT_V2_CAPABILITY_VERSION) &&
    rows.some((v) => v > STRICT_V2_CAPABILITY_VERSION)
  )
    throw new Error('Inconsistent migration history: capability marker missing');
}

export function rejectMissingParentProvenanceMigration(db: Database.Database): void {
  const rows = db
    .prepare('SELECT version FROM main._migrations WHERE version >= ?')
    .pluck()
    .all(STRICT_V2_PARENT_PROVENANCE_VERSION) as number[];
  if (
    !rows.includes(STRICT_V2_PARENT_PROVENANCE_VERSION) &&
    rows.some((version) => version > STRICT_V2_PARENT_PROVENANCE_VERSION)
  )
    throw new Error('Inconsistent migration history: parent provenance marker missing');
}
