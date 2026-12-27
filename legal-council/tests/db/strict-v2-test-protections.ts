import type Database from 'better-sqlite3';
import { STRICT_V2_VERSION16_EXPECTATIONS } from '../../src/db/strict-v2-attempt-migration.js';

export function restoreStrictV2Protections(db: Database.Database, names: string[]): void {
  for (const name of names) {
    const protection = STRICT_V2_VERSION16_EXPECTATIONS.protections.find(
      (definition) => definition.name === name,
    );
    if (!protection) throw new Error(`Missing strict v2 protection: ${name}`);
    db.exec(protection.sql);
  }
}
