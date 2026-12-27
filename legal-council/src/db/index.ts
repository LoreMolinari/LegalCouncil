/**
 * Barrel export for the data layer.
 *
 * Usage:
 *   import { openDb, createCase } from './db/index.js';
 *   // or individually:
 *   import { openDb } from './db/connection.js';
 *   import { createCase } from './db/cases.js';
 */

// Connection & migrations
export { openDb, closeDb, resetDb, openTestDb } from './connection.js';
export {
  applyMigrations,
  getCurrentVersion,
  listMigrations,
  SCHEMA_VERSION,
  type MigrationResult,
} from './migrations.js';
export { MIGRATION_VERSION, MIGRATION_SQL, migrationChecksum } from './schema.js';

// Types
export * from './types.js';

// Utilities
export { generateUuid, nowIso } from './utils.js';

// CRUD modules
export * from './cases.js';
export * from './documents.js';
export * from './dossier.js';
export * from './runs.js';
export * from './transcripts.js';
export * from './law_articles.js';
export * from './api_keys.js';
export * from './insights.js';
