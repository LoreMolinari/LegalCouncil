import Database from 'better-sqlite3';
import { applyMigrations } from '../../src/db/migrations.js';
import { canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';

export function strictV2Fixture(path = ':memory:'): Database.Database {
  const db = new Database(path);
  prepareStrictV2Writer(db);
  applyMigrations(db);
  db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date) VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, parent_run_id) VALUES ('root', 'case', NULL), ('child', 'case', 'root');`);
  db.prepare(
    `INSERT INTO strict_v2_roots VALUES ('root', 2, 'engine', 'strict_initial_launch', ?, ?, 10, 0, 1)`,
  ).run(Buffer.from('{}'), canonicalJsonSha256({}));
  db.prepare(
    `INSERT INTO strict_v2_attempts VALUES ('root', 1, ?, 'identity', 'nonce', 'active', 'now', NULL)`,
  ).run(process.pid);
  db.prepare(`INSERT INTO strict_v2_checkpoints VALUES ('root', 'child', 0, ?, ?)`).run(
    Buffer.from('{}'),
    canonicalJsonSha256({}),
  );
  return db;
}
