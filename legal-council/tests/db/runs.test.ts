import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createCase, createRun, listRuns, resetDb, updateRun } from '../../src/db/index.js';
import { nowIso } from '../../src/db/utils.js';
import { freshTestDb } from '../helpers/db-fixtures.js';

afterAll(() => {
  resetDb();
});

describe('runs', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = freshTestDb();
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
  });

  it('creates a run', () => {
    const r = createRun(db, {
      id: 'run-1',
      case_id: 'case-1',
      procedure_id: 'civil-cartaiba-v2',
      procedure_version: '2.0',
      n_runs: 3,
      axes_json: JSON.stringify({
        judge: 'measured',
        opposing: 'aggressive',
        procedural: 'strict',
      }),
    });
    expect(r.status).toBe('running');
    expect(r.n_runs).toBe(3);
  });

  it('moves a run through running, completed and stopped_at_cap via updateRun', () => {
    createRun(db, {
      id: 'run-1',
      case_id: 'case-1',
      procedure_id: 'civil-cartaiba-v2',
      procedure_version: '2.0',
      n_runs: 1,
      axes_json: '{}',
    });

    const started = updateRun(db, 'run-1', { status: 'running', started_at: nowIso() });
    expect(started?.status).toBe('running');
    expect(started?.started_at).toBeDefined();

    const completed = updateRun(db, 'run-1', { status: 'completed', completed_at: nowIso() });
    expect(completed?.status).toBe('completed');
    expect(completed?.completed_at).toBeDefined();

    createRun(db, {
      id: 'run-2',
      case_id: 'case-1',
      procedure_id: 'civil-cartaiba-v2',
      procedure_version: '2.0',
      n_runs: 1,
      axes_json: '{}',
    });
    const stopped = updateRun(db, 'run-2', { status: 'stopped_at_cap' });
    expect(stopped?.status).toBe('stopped_at_cap');
  });

  it('lists runs for a case', () => {
    createRun(db, {
      id: 'run-1',
      case_id: 'case-1',
      procedure_id: 'p1',
      procedure_version: '1',
      n_runs: 1,
      axes_json: '{}',
    });
    createRun(db, {
      id: 'run-2',
      case_id: 'case-1',
      procedure_id: 'p1',
      procedure_version: '1',
      n_runs: 1,
      axes_json: '{}',
    });

    expect(listRuns(db, 'case-1')).toHaveLength(2);
    expect(listRuns(db, 'case-1', { status: 'running' })).toHaveLength(2);
    expect(listRuns(db, 'case-1', { status: 'completed' })).toHaveLength(0);
  });
});
