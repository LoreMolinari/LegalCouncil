// Rows written by SQLite's datetime('now') (column defaults, older builds) hold UTC without a zone.
// The data layer returns them as ISO 8601 with Z and orders them by instant, not by text.

import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getApiKeyByProvider, listApiKeys } from '../../src/db/api_keys.js';
import { getCaseById, listCases } from '../../src/db/cases.js';
import { openTestDb, resetDb } from '../../src/db/connection.js';
import { getDocumentById, listDocuments } from '../../src/db/documents.js';
import { getDossierByCaseId, listFinalizedDossiers } from '../../src/db/dossier.js';
import { getInsightByCaseId, listAllInsights } from '../../src/db/insights.js';
import {
  listOutcomeRows,
  listTopLevelRunRows,
  listTranscriptRowsForRun,
} from '../../src/db/run-reads.js';
import { getRunById, listRuns } from '../../src/db/runs.js';

const OLD = '2025-03-04 05:06:07';
const ISO = '2025-03-04T05:06:07Z';
// Same day: the text order of these two is the reverse of their time order (' ' sorts before 'T').
const LATE_OLD = '2025-03-04 23:00:00';
const EARLY_ISO = '2025-03-04T01:00:00.000Z';

let db: Database.Database;

beforeEach(() => {
  resetDb();
  db = openTestDb();
});

afterEach(() => resetDb());

function insertCase(id: string, createdAt: string): void {
  db.prepare(
    `INSERT INTO cases (id, procedure_type, role, proceeding_start_date, created_at, updated_at)
     VALUES (?, 'civil', 'attore', '2025-01-01', ?, ?)`,
  ).run(id, createdAt, createdAt);
}

function insertDocument(id: string, createdAt: string): void {
  db.prepare(
    `INSERT INTO documents (id, case_id, file_path, side, classification, size_bytes, created_at)
     VALUES (?, 'c1', '/tmp/x.txt', 'attore', 'evidence', 1, ?)`,
  ).run(id, createdAt);
}

function insertDossier(caseId: string, at: string): void {
  db.prepare(
    `INSERT INTO dossier (id, case_id, finalized, created_at, updated_at) VALUES (?, ?, 1, ?, ?)`,
  ).run(`dossier-${caseId}`, caseId, at, at);
}

function insertInsight(caseId: string, at: string): void {
  db.prepare(`INSERT INTO insights (id, case_id, generated_at) VALUES (?, ?, ?)`).run(
    `insight-${caseId}`,
    caseId,
    at,
  );
}

function insertApiKey(provider: string, at: string): void {
  db.prepare(`INSERT INTO api_keys (id, provider, key_hash, created_at) VALUES (?, ?, 'h', ?)`).run(
    `key-${provider}`,
    provider,
    at,
  );
}

function insertRun(id: string, at: string): void {
  db.prepare(
    `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json, status,
       started_at, completed_at, created_at)
     VALUES (?, 'c1', 'p', '1', 1, '{}', 'completed', ?, ?, ?)`,
  ).run(id, at, at, at);
}

describe('timestamps stored without a zone', () => {
  it('are returned as ISO 8601 UTC by every row mapper', () => {
    insertCase('c1', OLD);
    insertDocument('d1', OLD);
    insertDossier('c1', OLD);
    insertInsight('c1', OLD);
    insertApiKey('openai', OLD);
    insertRun('r1', OLD);
    db.prepare(
      `INSERT INTO transcripts (id, run_id, sequence_number, actor, act_type, content, timestamp, created_at)
       VALUES ('t1', 'r1', 1, 'attore', 'written', 'x', ?, ?)`,
    ).run(OLD, OLD);
    db.prepare(`INSERT INTO run_outcomes (id, run_id, generated_at) VALUES ('r1', 'r1', ?)`).run(
      OLD,
    );

    const case_ = getCaseById(db, 'c1')!;
    expect([case_.created_at, case_.updated_at]).toEqual([ISO, ISO]);
    expect(getDocumentById(db, 'd1')!.created_at).toBe(ISO);
    const dossier = getDossierByCaseId(db, 'c1')!;
    expect([dossier.created_at, dossier.updated_at]).toEqual([ISO, ISO]);
    expect(getInsightByCaseId(db, 'c1')!.generated_at).toBe(ISO);
    expect(getApiKeyByProvider(db, 'openai')!.created_at).toBe(ISO);
    const run = getRunById(db, 'r1')!;
    expect([run.created_at, run.started_at, run.completed_at]).toEqual([ISO, ISO, ISO]);
    const [entry] = listTranscriptRowsForRun(db, 'r1');
    expect([entry!.timestamp, entry!.created_at]).toEqual([ISO, ISO]);
    expect(listOutcomeRows(db, 'r1')[0]!.generated_at).toBe(ISO);
  });

  it('leaves zoned, empty and missing values as stored', () => {
    insertCase('c1', EARLY_ISO);
    db.prepare(
      `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json, status, created_at)
       VALUES ('r1', 'c1', 'p', '1', 1, '{}', 'pending', '2025-03-04T05:06:07+02:00')`,
    ).run();

    expect(getCaseById(db, 'c1')!.created_at).toBe(EARLY_ISO);
    const run = getRunById(db, 'r1')!;
    expect(run.created_at).toBe('2025-03-04T05:06:07+02:00');
    expect(run.started_at).toBeNull();
  });

  it('order newest first by instant when old and ISO values share a day', () => {
    insertCase('c1', EARLY_ISO);
    insertCase('c2', LATE_OLD);
    insertDocument('d-early', EARLY_ISO);
    insertDocument('d-late', LATE_OLD);
    insertDossier('c1', EARLY_ISO);
    insertDossier('c2', LATE_OLD);
    insertInsight('c1', EARLY_ISO);
    insertInsight('c2', LATE_OLD);
    insertApiKey('openai', EARLY_ISO);
    insertApiKey('anthropic', LATE_OLD);
    insertRun('r-early', EARLY_ISO);
    insertRun('r-late', LATE_OLD);

    expect(listCases(db).map((c) => c.id)).toEqual(['c2', 'c1']);
    expect(listCases(db, { procedure_type: 'civil' }).map((c) => c.id)).toEqual(['c2', 'c1']);
    expect(listDocuments(db, 'c1').map((d) => d.id)).toEqual(['d-late', 'd-early']);
    expect(listFinalizedDossiers(db).map((d) => d.case_id)).toEqual(['c2', 'c1']);
    expect(listAllInsights(db).map((i) => i.case_id)).toEqual(['c2', 'c1']);
    expect(listApiKeys(db).map((k) => k.provider)).toEqual(['anthropic', 'openai']);
    expect(listRuns(db, 'c1').map((r) => r.id)).toEqual(['r-late', 'r-early']);
    expect(listTopLevelRunRows(db, 'c1').map((r) => r.id)).toEqual(['r-late', 'r-early']);
  });
});
