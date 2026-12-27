import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { applyStrictSchemaV1 } from '../../src/db/strict-schema.js';
import { legacyWrite } from '../../src/db/legacy-write-guard.js';
import { createRunStore } from '../../src/db/run-store.js';
import { deleteCase } from '../../src/db/cases.js';
import { eraseCase } from '../../src/db/case-erasure.js';
import {
  finishRun,
  insertOutcomes,
  refreshHeartbeat,
  replaceChildRuns,
  setOwnerAndCap,
  updateRun,
} from '../../src/db/runs.js';

function setup(db: Database.Database): void {
  db.pragma('foreign_keys = ON');
  applyMigrations(db);
  db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
    VALUES ('case', 'civil', 'attore', '2025-01-01'), ('other-case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, status, cost_cap_usd) VALUES
      ('root', 'case', 'running', 5), ('other', 'other-case', 'running', 2);
    INSERT INTO runs (id, case_id, parent_run_id, status) VALUES
      ('child', 'case', 'root', 'running'), ('sibling', 'case', 'root', 'running');`);
  db.transaction(() => applyStrictSchemaV1(db)).immediate();
  db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run('root', '{}', 'a'.repeat(64));
}

describe('production legacy writers against strict records', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    setup(db);
  });
  afterEach(() => db.close());

  it('refuses root, child, sibling, outcomes and deletion without changing any row', () => {
    const store = createRunStore(db);
    const cost = { id: 'cost', runId: 'child', provider: 'p', model: 'm', costUsd: 1 };
    const entry = {
      id: 'entry',
      run_id: 'sibling',
      actor: 'a',
      actType: 'written' as const,
      content: 'x',
      isAiGenerated: true,
      phaseId: 'p',
      turnAct: 'a',
    };
    const outcome = {
      id: 'child',
      run_id: 'root',
      procedure_id: 'p',
      fatti: '',
      diritto: '',
      motivazione: '',
      dispositivo: '',
      normalized_outcome: 'partial',
      penal_outcome_json: null,
      total_spend_usd: 0,
      generated_at: 't',
    };
    const before = db.prepare('SELECT * FROM runs ORDER BY id').all();
    const writes = [
      () => updateRun(db, 'child', { status: 'completed' }),
      () => setOwnerAndCap(db, 'root', process.pid, 8),
      () => refreshHeartbeat(db, 'sibling'),
      () => replaceChildRuns(db, 'root', []),
      () => finishRun(db, 'root', 'errored', 'error', []),
      () => insertOutcomes(db, [outcome]),
      () => store.recordCost(cost),
      () => store.appendTranscript(entry),
      () => store.recordTurn(cost, entry),
      () => deleteCase(db, 'case'),
      () => eraseCase(db, 'case'),
    ];
    for (const write of writes) expect(write).toThrow('Legacy write refused');
    expect(db.prepare('SELECT * FROM runs ORDER BY id').all()).toEqual(before);
    for (const table of ['cost_events', 'transcripts', 'run_outcomes']) {
      expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
    }
    expect(db.prepare('SELECT count(*) FROM cases').pluck().get()).toBe(2);
  });

  it('permits unrelated legacy writes and protects an upsert colliding with a strict outcome', () => {
    expect(updateRun(db, 'other', { status: 'completed' })?.status).toBe('completed');
    db.exec(`INSERT INTO run_outcomes (id, run_id, procedure_id, fatti, diritto, motivazione, dispositivo, normalized_outcome, total_spend_usd, generated_at)
      VALUES ('collision', 'root', '', 'original', '', '', '', 'partial', 0, 't')`);
    expect(() =>
      insertOutcomes(db, [
        {
          id: 'collision',
          run_id: 'other',
          procedure_id: '',
          fatti: 'changed',
          diritto: '',
          motivazione: '',
          dispositivo: '',
          normalized_outcome: 'partial',
          penal_outcome_json: null,
          total_spend_usd: 0,
          generated_at: 't',
        },
      ]),
    ).toThrow('Legacy write refused');
    expect(db.prepare("SELECT fatti FROM run_outcomes WHERE id='collision'").pluck().get()).toBe(
      'original',
    );
  });

  it('retains a strict outcome even when its legacy parent belongs to another case', () => {
    db.exec(`INSERT INTO run_outcomes (id, run_id, procedure_id, fatti, diritto, motivazione, dispositivo, normalized_outcome, total_spend_usd, generated_at)
      VALUES ('child', 'other', '', 'original', '', '', '', 'partial', 0, 't')`);
    expect(() => eraseCase(db, 'other-case')).toThrow('Legacy write refused');
    expect(db.prepare("SELECT fatti FROM run_outcomes WHERE id = 'child'").pluck().get()).toBe(
      'original',
    );
    expect(db.prepare("SELECT id FROM cases WHERE id = 'other-case'").pluck().get()).toBe(
      'other-case',
    );
  });

  it('fails closed for a partial schema, even for unrelated runs and empty cases', () => {
    db.exec('DROP TABLE strict_resume_requests');
    expect(() => refreshHeartbeat(db, 'other')).toThrow('Legacy write refused');
    expect(() => eraseCase(db, 'other-case')).toThrow('Legacy write refused');
  });
});

describe('legacy write lock', () => {
  it('cannot upgrade a stale WAL snapshot after another connection claims the root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-legacy-wal-'));
    const db = new Database(join(dir, 'db.sqlite'));
    const other = new Database(join(dir, 'db.sqlite'), { timeout: 0 });
    try {
      db.pragma('journal_mode = WAL');
      setup(db);
      other.pragma('foreign_keys = ON');
      expect(() =>
        db.transaction(() =>
          legacyWrite(db, ['other'], () => {
            other
              .prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)')
              .run('other', '{}', 'b'.repeat(64));
            db.prepare("UPDATE runs SET heartbeat_at = 'unsafe' WHERE id = 'other'").run();
          }),
        )(),
      ).toThrow(/locked|busy/i);
      expect(
        db.prepare("SELECT heartbeat_at FROM runs WHERE id = 'other'").pluck().get(),
      ).toBeNull();
      expect(
        db.prepare("SELECT root_id FROM strict_runs WHERE root_id = 'other'").pluck().get(),
      ).toBe('other');
    } finally {
      other.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('holds a file-backed write lock from the strict check through the mutation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-legacy-guard-'));
    const db = new Database(join(dir, 'db.sqlite'));
    const other = new Database(join(dir, 'db.sqlite'), { timeout: 0 });
    try {
      setup(db);
      other.pragma('foreign_keys = ON');
      legacyWrite(db, ['other'], () => {
        expect(() =>
          other
            .prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)')
            .run('other', '{}', 'b'.repeat(64)),
        ).toThrow(/locked|busy/i);
        db.prepare("UPDATE runs SET heartbeat_at = 'new' WHERE id = 'other'").run();
      });
      other
        .prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)')
        .run('other', '{}', 'b'.repeat(64));
      expect(() => refreshHeartbeat(db, 'other')).toThrow('Legacy write refused');
      expect(db.prepare("SELECT heartbeat_at FROM runs WHERE id='other'").pluck().get()).toBe(
        'new',
      );
    } finally {
      other.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
