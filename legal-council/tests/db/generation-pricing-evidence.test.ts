import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import {
  GENERATION_PRICING_EVIDENCE_SQL,
  GENERATION_PRICING_EVIDENCE_VERSION,
} from '../../src/db/generation-pricing-evidence-schema.js';
import {
  findGenerationPricingEvidence,
  recordGenerationPricingEvidence,
} from '../../src/db/generation-pricing-evidence.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { strictV2Fixture } from './strict-v2-fixture.js';

const evidence = {
  version: 'example-v1',
  policy: { provider: 'example', rates: [1, 2] },
};
const record = { rootId: 'root', generation: 1, evidence };

function revertVersion19(db: Database.Database): void {
  db.exec(`DROP TABLE strict_v2_generation_pricing_evidence;
    DELETE FROM _migrations WHERE version = 19`);
}

describe('generation pricing evidence repository', () => {
  it('upgrades v18 without changing existing generations or backfilling evidence', () => {
    const db = strictV2Fixture();
    try {
      revertVersion19(db);
      const before = db.prepare('SELECT * FROM strict_v2_attempts').all();
      expect(applyMigrations(db)).toMatchObject({ applied: true, version: 19 });
      expect(db.prepare('SELECT * FROM strict_v2_attempts').all()).toEqual(before);
      expect(findGenerationPricingEvidence(db, 'root', 1)).toBeUndefined();
      expect(db.prepare('SELECT checksum FROM _migrations WHERE version = 19').get()).toEqual({
        checksum: createHash('sha256')
          .update(GENERATION_PRICING_EVIDENCE_SQL)
          .digest('hex')
          .slice(0, 16),
      });
      expect(applyMigrations(db).applied).toBe(false);
      db.prepare("UPDATE _migrations SET checksum = 'bad' WHERE version = 19").run();
      expect(() => applyMigrations(db)).toThrow(/Migration 19 checksum mismatch/);
    } finally {
      db.close();
    }
  });

  it('rolls back all v19 DDL and its marker on a trigger collision', () => {
    const db = strictV2Fixture();
    try {
      revertVersion19(db);
      db.exec(`CREATE TABLE unrelated (value TEXT);
        INSERT INTO unrelated VALUES ('preserved');
        CREATE TRIGGER strict_v2_generation_pricing_evidence_no_delete
        BEFORE DELETE ON unrelated BEGIN SELECT RAISE(ABORT, 'collision'); END;`);
      expect(() => applyMigrations(db)).toThrow();
      expect(db.prepare('SELECT MAX(version) AS version FROM _migrations').get()).toEqual({
        version: 18,
      });
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name = 'strict_v2_generation_pricing_evidence'",
          )
          .get(),
      ).toBeUndefined();
      expect(db.prepare('SELECT * FROM unrelated').all()).toEqual([{ value: 'preserved' }]);
    } finally {
      db.close();
    }
  });

  it('stores detached canonical evidence and rejects updates, deletes and replace', () => {
    const db = strictV2Fixture();
    try {
      strictV2Write(db, () => recordGenerationPricingEvidence(db, record));
      const loaded = findGenerationPricingEvidence(db, 'root', 1);
      expect(loaded).toEqual(record);
      expect(loaded?.evidence).not.toBe(evidence);
      expect(() =>
        db.exec("UPDATE strict_v2_generation_pricing_evidence SET evidence_bytes = X'7B7D'"),
      ).toThrow(/append-only/);
      expect(() => db.exec('DELETE FROM strict_v2_generation_pricing_evidence')).toThrow(
        /append-only/,
      );
      db.pragma('recursive_triggers = OFF');
      expect(() =>
        db
          .prepare(
            'INSERT OR REPLACE INTO strict_v2_generation_pricing_evidence SELECT * FROM strict_v2_generation_pricing_evidence',
          )
          .run(),
      ).toThrow(/already exists/);
      expect(findGenerationPricingEvidence(db, 'root', 1)).toEqual(record);
    } finally {
      db.close();
    }
  });

  it('requires a strict transaction and a real generation, and rolls back related writes', () => {
    const db = strictV2Fixture();
    try {
      expect(() => recordGenerationPricingEvidence(db, record)).toThrow(/transaction/);
      expect(() =>
        strictV2Write(db, () => recordGenerationPricingEvidence(db, { ...record, generation: 2 })),
      ).toThrow(/FOREIGN KEY/);
      expect(() =>
        strictV2Write(db, () => {
          db.prepare(
            "INSERT INTO cases (id, procedure_type, role, proceeding_start_date) VALUES ('other', 'civil', 'attore', '2025-01-01')",
          ).run();
          recordGenerationPricingEvidence(db, record);
          throw new Error('abort');
        }),
      ).toThrow('abort');
      expect(findGenerationPricingEvidence(db, 'root', 1)).toBeUndefined();
      expect(db.prepare("SELECT id FROM cases WHERE id = 'other'").get()).toBeUndefined();
      expect(() =>
        strictV2Write(db, () => {
          recordGenerationPricingEvidence(db, record);
          recordGenerationPricingEvidence(db, record);
        }),
      ).toThrow(/already exists/);
      expect(findGenerationPricingEvidence(db, 'root', 1)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('rejects invalid identities, noncanonical evidence, corrupted bytes and missing protections', () => {
    const db = strictV2Fixture();
    try {
      expect(() => findGenerationPricingEvidence(db, '', 1)).toThrow(/identity/);
      expect(() => findGenerationPricingEvidence(db, 'root', Number.MAX_SAFE_INTEGER + 1)).toThrow(
        /identity/,
      );
      expect(() =>
        strictV2Write(db, () =>
          recordGenerationPricingEvidence(db, { ...record, evidence: { value: undefined } }),
        ),
      ).toThrow();
      db.prepare('INSERT INTO strict_v2_generation_pricing_evidence VALUES (?, ?, ?, ?)').run(
        'root',
        1,
        Buffer.from('{}'),
        '0'.repeat(64),
      );
      expect(() => findGenerationPricingEvidence(db, 'root', 1)).toThrow(/Digest mismatch/);
      db.exec('DROP TRIGGER strict_v2_generation_pricing_evidence_no_update');
      expect(() => findGenerationPricingEvidence(db, 'root', 1)).toThrow(/schema unavailable/);
    } finally {
      db.close();
    }
  });

  it('rejects a shadowed table and missing migration marker', () => {
    const db = strictV2Fixture();
    try {
      db.exec('CREATE TEMP TABLE strict_v2_generation_pricing_evidence (value TEXT)');
      expect(() => findGenerationPricingEvidence(db, 'root', 1)).toThrow(/schema unavailable/);
      db.exec('DROP TABLE temp.strict_v2_generation_pricing_evidence');
      db.prepare('DELETE FROM _migrations WHERE version = ?').run(
        GENERATION_PRICING_EVIDENCE_VERSION,
      );
      expect(() => findGenerationPricingEvidence(db, 'root', 1)).toThrow(/schema unavailable/);
    } finally {
      db.close();
    }
  });

  it.each([
    [
      'main trigger',
      `CREATE TRIGGER injected AFTER INSERT ON strict_v2_generation_pricing_evidence
       BEGIN SELECT 1; END`,
    ],
    [
      'temporary trigger',
      `CREATE TEMP TRIGGER injected AFTER INSERT ON main.strict_v2_generation_pricing_evidence
       BEGIN SELECT 1; END`,
    ],
    [
      'additional unique index',
      'CREATE UNIQUE INDEX injected ON strict_v2_generation_pricing_evidence(evidence_sha256)',
    ],
  ])('rejects an unexpected %s before reads and writes', (_label, sql) => {
    const db = strictV2Fixture();
    try {
      db.exec(sql);
      expect(() => findGenerationPricingEvidence(db, 'root', 1)).toThrow(/schema unavailable/);
      expect(() => strictV2Write(db, () => recordGenerationPricingEvidence(db, record))).toThrow(
        /schema unavailable/,
      );
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM strict_v2_generation_pricing_evidence').get(),
      ).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });

  it.each([
    ['noncanonical JSON', Buffer.from('{ "version": 1 }')],
    ['invalid UTF-8', Buffer.from([0xff])],
    ['JSON array', Buffer.from('[]')],
  ])('rejects %s even when its digest matches', (_label, bytes) => {
    const db = strictV2Fixture();
    try {
      db.prepare('INSERT INTO strict_v2_generation_pricing_evidence VALUES (?, ?, ?, ?)').run(
        'root',
        1,
        bytes,
        createHash('sha256').update(bytes).digest('hex'),
      );
      expect(() => findGenerationPricingEvidence(db, 'root', 1)).toThrow();
    } finally {
      db.close();
    }
  });

  it('rejects orphaned evidence written with foreign keys disabled', () => {
    const db = strictV2Fixture();
    try {
      db.pragma('foreign_keys = OFF');
      const bytes = Buffer.from('{}');
      db.prepare('INSERT INTO strict_v2_generation_pricing_evidence VALUES (?, ?, ?, ?)').run(
        'missing',
        1,
        bytes,
        createHash('sha256').update(bytes).digest('hex'),
      );
      db.pragma('foreign_keys = ON');
      expect(() => findGenerationPricingEvidence(db, 'root', 1)).toThrow(/schema unavailable/);
      expect(() => strictV2Write(db, () => recordGenerationPricingEvidence(db, record))).toThrow(
        /schema unavailable/,
      );
    } finally {
      db.close();
    }
  });
});
