// Every timestamp the data layer writes carries its zone, so readers in any zone parse the same instant.

import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApiKey } from '../../src/db/api_keys.js';
import { createCase, getCaseById, setCaseName } from '../../src/db/cases.js';
import { resetDb, openTestDb } from '../../src/db/connection.js';
import { createDocument } from '../../src/db/documents.js';
import { createInsight, saveInsight } from '../../src/db/insights.js';
import { createRun, listChildRuns, replaceChildRuns } from '../../src/db/runs.js';

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
let db: Database.Database;
let caseId: string;

beforeEach(() => {
  resetDb();
  db = openTestDb();
  caseId = createCase(db, {
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2025-01-01',
  }).id;
});

afterEach(() => resetDb());

describe('stored timestamps', () => {
  it('stores document, api key and case rename times as ISO UTC', () => {
    const doc = createDocument(db, {
      case_id: caseId,
      file_path: '/tmp/x.pdf',
      side: 'attore',
      classification: 'evidence',
      size_bytes: 1,
    });
    const key = createApiKey(db, { provider: 'openai', key_hash: 'hash' });
    setCaseName(db, caseId, 'Renamed');

    expect(doc.created_at).toMatch(ISO_UTC);
    expect(key.created_at).toMatch(ISO_UTC);
    expect(getCaseById(db, caseId)!.updated_at).toMatch(ISO_UTC);
  });

  it('stores insight generation times as ISO UTC on create and on save', () => {
    const created = createInsight(db, {
      id: 'insight-1',
      case_id: caseId,
      strengths: '',
      weaknesses: '',
    });
    expect(created.generated_at).toMatch(ISO_UTC);
    db.prepare("UPDATE insights SET generated_at = '2020-01-01 00:00:00'").run();

    const saved = saveInsight(db, caseId, {
      run_ids: [],
      strengths: 's',
      weaknesses: 'w',
      actionable_points: '[]',
    });
    expect(saved.generated_at).toMatch(ISO_UTC);
  });

  it('stores child run creation times as ISO UTC', () => {
    const parent = createRun(db, {
      case_id: caseId,
      procedure_id: 'p',
      procedure_version: '1',
      n_runs: 1,
      axes_json: '{}',
    });
    replaceChildRuns(db, parent.id, [
      {
        id: 'child-1',
        case_id: caseId,
        procedure_id: 'p',
        procedure_version: '1',
        axes_json: '{}',
        started_at: new Date().toISOString(),
        profile_json: '{}',
        cost_estimate_usd: 0,
        cost_cap_usd: 1,
        parent_run_id: parent.id,
      },
    ]);

    expect(listChildRuns(db, parent.id)[0]!.created_at).toMatch(ISO_UTC);
  });
});
