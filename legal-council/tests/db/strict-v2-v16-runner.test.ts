import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FINAL_SCHEMA_SQL, RETIRE_UNUSED_SCHEMA_SQL } from '../../src/db/final-schema.js';
import { DOCUMENT_SIDES_SQL, migrateDocumentSides } from '../../src/db/document-sides-migration.js';
import { GENERATION_PRICING_EVIDENCE_SQL } from '../../src/db/generation-pricing-evidence-schema.js';
import { applyMigrations } from '../../src/db/migrations.js';
import { STRICT_V2_SCHEMA_SQL, applyStrictV2Schema } from '../../src/db/strict-v2-schema.js';
import { STRICT_V2_SETTLEMENT_SQL } from '../../src/db/strict-v2-settlement-schema.js';
import { STRICT_V2_REFUSAL_SQL } from '../../src/db/strict-v2-refusal-provenance.js';
import { STRICT_V2_ACCEPTED_RECEIPT_SQL } from '../../src/db/strict-v2-accepted-receipt.js';
import { STRICT_V2_STARTUP_INTENT_SQL } from '../../src/db/strict-v2-startup-intent.js';

function createVersion15(db: Database.Database): void {
  db.pragma('foreign_keys = OFF');
  db.exec(FINAL_SCHEMA_SQL + RETIRE_UNUSED_SCHEMA_SQL);
  db.transaction(() => applyStrictV2Schema(db)).immediate();
  db.transaction(() => migrateDocumentSides(db)).immediate();
  db.exec(
    STRICT_V2_SETTLEMENT_SQL +
      STRICT_V2_REFUSAL_SQL +
      STRICT_V2_ACCEPTED_RECEIPT_SQL +
      STRICT_V2_STARTUP_INTENT_SQL,
  );
  const record = db.prepare('INSERT INTO _migrations (version, checksum) VALUES (?, ?)');
  for (const [version, sql] of [
    [8, FINAL_SCHEMA_SQL],
    [9, RETIRE_UNUSED_SCHEMA_SQL],
    [10, STRICT_V2_SCHEMA_SQL],
    [11, DOCUMENT_SIDES_SQL],
    [12, STRICT_V2_SETTLEMENT_SQL],
    [13, STRICT_V2_REFUSAL_SQL],
    [14, STRICT_V2_ACCEPTED_RECEIPT_SQL],
    [15, STRICT_V2_STARTUP_INTENT_SQL],
  ] as const) {
    const checksum = createHash('sha256').update(sql).digest('hex');
    record.run(version, version === 10 ? checksum : checksum.slice(0, 16));
  }
  db.pragma('foreign_keys = ON');
}

function insertEvidence(db: Database.Database): void {
  db.exec(`
    INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
      VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id) VALUES ('root', 'case');
    INSERT INTO strict_v2_roots VALUES ('root', 2, 'engine', 'strict_initial_launch',
      X'7B7D', '${'0'.repeat(64)}', 10, 0, 1);
    INSERT INTO strict_v2_attempts VALUES ('root', 1, 42, 'owner', 'nonce', 'active', 'now', NULL);
    INSERT INTO strict_v2_journal VALUES ('root', 1, 2, 'op', 'test', 1, NULL,
      NULL, NULL, X'7B7D', '${'0'.repeat(64)}', NULL, 'now');
  `);
}

function runContender(path: string): Promise<{ applied: boolean; version: number }> {
  const script = `
    import Database from 'better-sqlite3';
    import { applyMigrations } from ${JSON.stringify(resolve('dist/db/migrations.js'))};
    const db = new Database(process.argv[1], { timeout: 10000 });
    db.pragma('foreign_keys = ON');
    try { console.log(JSON.stringify(applyMigrations(db))); } finally { db.close(); }
  `;
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, path], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(stderr));
      else {
        try {
          resolveResult(JSON.parse(stdout) as { applied: boolean; version: number });
        } catch (error) {
          reject(error);
        }
      }
    });
  });
}

describe('v16 migration runner', () => {
  it('installs v16 atomically on a fresh foreign-keys-on database', () => {
    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = ON');
      const result = applyMigrations(db);
      expect(result).toEqual({
        applied: true,
        version: 19,
        checksum: createHash('sha256')
          .update(GENERATION_PRICING_EVIDENCE_SQL)
          .digest('hex')
          .slice(0, 16),
      });
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(applyMigrations(db).applied).toBe(false);
    } finally {
      db.close();
    }
  });

  it('upgrades v15 evidence and preserves references and foreign-key mode', () => {
    const db = new Database(':memory:');
    try {
      createVersion15(db);
      insertEvidence(db);
      const attempts = db.prepare('SELECT * FROM strict_v2_attempts').all();
      const journal = db.prepare('SELECT * FROM strict_v2_journal').all();
      expect(applyMigrations(db).version).toBe(19);
      expect(db.prepare('SELECT * FROM strict_v2_attempts').all()).toEqual(attempts);
      expect(db.prepare('SELECT * FROM strict_v2_journal').all()).toEqual(journal);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.pragma('foreign_key_check')).toEqual([]);
      db.exec("UPDATE strict_v2_attempts SET state = 'orphaned', ended_at = 'now'");
      db.exec(
        "INSERT INTO strict_v2_attempts VALUES ('root', 2, NULL, NULL, 'next', 'unbound', 'now', NULL)",
      );
      expect(() => db.exec('DELETE FROM strict_v2_attempts')).toThrow();
      db.prepare("UPDATE _migrations SET checksum = 'bad' WHERE version = 16").run();
      expect(() => applyMigrations(db)).toThrow(/Migration 16 checksum mismatch/);
    } finally {
      db.close();
    }
  });

  it('rolls back v16 DDL and marker on invalid old evidence', () => {
    const db = new Database(':memory:');
    try {
      createVersion15(db);
      insertEvidence(db);
      const trigger = STRICT_V2_SCHEMA_SQL.match(
        /CREATE TRIGGER strict_v2_attempt_identity_immutable[\s\S]*?END;/,
      )![0];
      db.pragma('ignore_check_constraints = ON');
      db.exec(
        "DROP TRIGGER strict_v2_attempt_identity_immutable; UPDATE strict_v2_attempts SET worker_pid = 'bad'",
      );
      db.exec(trigger);
      db.pragma('ignore_check_constraints = OFF');
      const schema = db
        .prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name')
        .all();
      expect(() => applyMigrations(db)).toThrow(/CHECK constraint/);
      expect(
        db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
      ).toEqual(schema);
      expect(db.prepare('SELECT worker_pid FROM strict_v2_attempts').pluck().get()).toBe('bad');
      expect(
        db.prepare('SELECT version FROM _migrations WHERE version = 16').get(),
      ).toBeUndefined();
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally {
      db.close();
    }
  });

  it('serializes competing v15 upgrades across processes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-v16-race-'));
    const path = join(directory, 'database.sqlite');
    const db = new Database(path);
    try {
      createVersion15(db);
      insertEvidence(db);
      db.close();
      const results = await Promise.all([runContender(path), runContender(path)]);
      // Versions 16..19 each commit in their own IMMEDIATE transaction, so contending
      // processes may legitimately split those migrations while serializing every step.
      expect(results.some((result) => result.applied)).toBe(true);
      expect(results.map((result) => result.version)).toEqual([19, 19]);
      const reopened = new Database(path);
      try {
        expect(
          reopened
            .prepare('SELECT version FROM _migrations WHERE version >= 16 ORDER BY version')
            .pluck()
            .all(),
        ).toEqual([16, 17, 18, 19]);
        expect(reopened.prepare('SELECT COUNT(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
        expect(reopened.pragma('foreign_key_check')).toEqual([]);
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
