import type Database from 'better-sqlite3';
import { STRICT_V2_SCHEMA_SQL } from '../../src/db/strict-v2-schema.js';

export function revertVersion16(db: Database.Database): void {
  const table = STRICT_V2_SCHEMA_SQL.match(/CREATE TABLE strict_v2_attempts \([\s\S]*?\n\);/)![0];
  const index = STRICT_V2_SCHEMA_SQL.match(
    /CREATE UNIQUE INDEX strict_v2_one_live_attempt[\s\S]*?;/,
  )![0];
  const triggers = Array.from(
    STRICT_V2_SCHEMA_SQL.matchAll(/CREATE TRIGGER strict_v2_attempt_\w+[\s\S]*?END;/g),
    (match) => match[0],
  );
  const dependents = db
    .prepare(
      `SELECT name, sql FROM sqlite_master WHERE type = 'trigger'
       AND tbl_name <> 'strict_v2_attempts' AND instr(lower(sql), 'strict_v2_attempts') > 0`,
    )
    .all() as Array<{ name: string; sql: string }>;
  const foreignKeys = db.pragma('foreign_keys', { simple: true });
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(`DROP TABLE IF EXISTS strict_v2_generation_pricing_evidence;
        DELETE FROM _migrations WHERE version = 19;
        DROP TABLE IF EXISTS strict_v2_parent_provenance;
        DELETE FROM _migrations WHERE version = 18;
        DROP TABLE IF EXISTS strict_v2_spawn_capability_bindings;
        DROP TABLE IF EXISTS strict_v2_spawn_capabilities;
        DELETE FROM _migrations WHERE version = 17`);
      for (const trigger of dependents)
        db.exec(`DROP TRIGGER "${trigger.name.replaceAll('"', '""')}"`);
      db.exec(`CREATE TEMP TABLE saved_attempts AS SELECT * FROM strict_v2_attempts;
        DROP TABLE strict_v2_attempts; ${table}
        INSERT INTO strict_v2_attempts SELECT * FROM saved_attempts;
        DROP TABLE saved_attempts; ${index} ${triggers.join('\n')}`);
      for (const trigger of dependents) db.exec(trigger.sql);
      db.exec('DELETE FROM _migrations WHERE version = 16');
    }).immediate();
  } finally {
    if (foreignKeys === 1) db.pragma('foreign_keys = ON');
  }
}
