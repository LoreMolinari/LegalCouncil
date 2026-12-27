import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import {
  applyMigrations,
  createCase,
  createRun,
  listAiTranscripts,
  openTestDb,
  resetDb,
} from '../../src/db/index.js';
import { appendTranscriptFixture } from '../helpers/db-fixtures.js';

afterAll(() => {
  resetDb();
});

describe('listAiTranscripts', () => {
  let db: Database.Database;

  beforeEach(() => {
    resetDb();
    db = openTestDb();
    applyMigrations(db);
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
    createRun(db, {
      id: 'run-1',
      case_id: 'case-1',
      procedure_id: 'civil-cartaiba-v2',
      procedure_version: '2.0',
      n_runs: 1,
      axes_json: '{}',
    });
  });

  it('returns only AI-generated entries, in sequence order, with store-assigned numbers', () => {
    appendTranscriptFixture(db, {
      run_id: 'run-1',
      actor: 'Judge',
      act_type: 'ruling',
      content: 'a',
      is_ai_generated: true,
    });
    appendTranscriptFixture(db, {
      run_id: 'run-1',
      actor: 'Clerk',
      act_type: 'ruling',
      content: 'human',
      is_ai_generated: false,
    });
    appendTranscriptFixture(db, {
      run_id: 'run-1',
      actor: 'Judge',
      act_type: 'ruling',
      content: 'b',
      is_ai_generated: true,
    });

    const ai = listAiTranscripts(db, 'run-1');
    expect(ai.map((t) => t.content)).toEqual(['a', 'b']);
    expect(ai.map((t) => t.sequence_number)).toEqual([1, 3]);
  });
});
