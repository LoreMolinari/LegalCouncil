// Row mapping: every table reads explicit columns through one mapper, and the transcript
// shape is the same from every read path.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import {
  createCase,
  createRun,
  listAiTranscripts,
  resetDb,
  updateRun,
} from '../../src/db/index.js';
import { listRunTranscript, listRunTranscriptSince } from '../../src/services/run-reads.js';
import { appendTranscriptFixture, freshTestDb } from '../helpers/db-fixtures.js';

afterAll(() => {
  resetDb();
});

describe('the data layer reads explicit columns', () => {
  it('has no SELECT * in src/db', () => {
    const dir = join(process.cwd(), 'src', 'db');
    const offenders = readdirSync(dir)
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => /SELECT\s+\*/i.test(readFileSync(join(dir, file), 'utf8')));
    expect(offenders).toEqual([]);
  });
});

describe('one transcript shape', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = freshTestDb();
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
    createRun(db, {
      id: 'run-1',
      case_id: 'case-1',
      procedure_id: 'civil_ordinary',
      procedure_version: '1',
      n_runs: 1,
      axes_json: '{}',
    });
    updateRun(db, 'run-1', { status: 'running' });
    appendTranscriptFixture(db, {
      run_id: 'run-1',
      actor: 'Judge',
      act_type: 'ruling',
      content: 'ruling',
      is_ai_generated: true,
    });
    db.prepare(
      "UPDATE transcripts SET phase_id = 'p1', turn_act = 'ai_act', timestamp = '2024-01-01T00:00:00Z'",
    ).run();
  });

  it('gives the same fields, with booleans, from the db read and from the run view', () => {
    const [fromDb] = listAiTranscripts(db, 'run-1');
    expect(fromDb).toMatchObject({
      is_ai_generated: true,
      phase_id: 'p1',
      turn_act: 'ai_act',
      timestamp: '2024-01-01T00:00:00Z',
    });
    expect(Object.keys(fromDb).sort()).toEqual(
      [
        'act_type',
        'actor',
        'content',
        'created_at',
        'id',
        'is_ai_generated',
        'phase_id',
        'run_id',
        'sequence_number',
        'timestamp',
        'turn_act',
      ].sort(),
    );
    const [fromView] = listRunTranscript(db, 'run-1', 10, 0);
    expect(fromView).toMatchObject({ is_ai_generated: true, phase_id: 'p1', sequence: 1 });
    const since = listRunTranscriptSince(db, 'run-1', 0, 10);
    expect(since.entries[0]).toMatchObject({
      is_ai_generated: true,
      timestamp: '2024-01-01T00:00:00Z',
    });
  });
});
