// The insights table (src/db/insights.ts): each content column is encoded exactly once, on the insert
// and the update path, and run_ids goes through one row mapper.

import { describe, it, expect, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import {
  addRunToInsight,
  createInsight,
  deleteInsight,
  getInsightByCaseId,
  listAllInsights,
  saveInsight,
  updateInsight,
} from '../../src/db/insights.js';
import { openInsightsDb, seedCase, CASE_ID } from '../core/insights/fixtures.js';
import { freshTestDb } from '../helpers/db-fixtures.js';
import { createCase } from '../../src/db/cases.js';

const POINTS = [{ id: 'a1', title: 'Depositare la memoria' }];

let db: Database.Database;

beforeEach(() => {
  db = openInsightsDb();
  seedCase(db);
});

function rawColumn(column: 'actionable_points' | 'run_ids' | 'generated_at'): string {
  const row = db
    .prepare(`SELECT ${column} AS value FROM insights WHERE case_id = ?`)
    .get(CASE_ID) as { value: string };
  return row.value;
}

describe('updateInsight', () => {
  it('stores a JSON string as-is when the row already exists (no double encoding)', () => {
    createInsight(db, {
      id: 'ins-1',
      case_id: CASE_ID,
      strengths: '[]',
      weaknesses: '[]',
      actionable_points: '[]',
    });
    updateInsight(db, CASE_ID, { actionable_points: JSON.stringify(POINTS) });
    expect(rawColumn('actionable_points')).toBe(JSON.stringify(POINTS));
    expect(getInsightByCaseId(db, CASE_ID)!.actionable_points).toEqual(POINTS);
  });

  it('encodes an array once on the update path, like the insert path', () => {
    createInsight(db, {
      id: 'ins-1',
      case_id: CASE_ID,
      strengths: '[]',
      weaknesses: '[]',
      actionable_points: POINTS,
    });
    expect(rawColumn('actionable_points')).toBe(JSON.stringify(POINTS));
    updateInsight(db, CASE_ID, {
      actionable_points: [...POINTS, { id: 'a2', title: 'Sentire il teste' }],
    });
    expect(JSON.parse(rawColumn('actionable_points'))).toHaveLength(2);
  });

  it('keeps the run_ids it is given when it creates the row', () => {
    updateInsight(db, CASE_ID, {
      run_ids: ['run-1'],
      strengths: '[]',
      weaknesses: '[]',
      actionable_points: '[]',
    });
    expect(getInsightByCaseId(db, CASE_ID)!.run_ids).toEqual(['run-1']);
  });
});

describe('saveInsight', () => {
  it('creates the row when the case has none', () => {
    const saved = saveInsight(db, CASE_ID, {
      run_ids: ['run-1'],
      strengths: '[]',
      weaknesses: '[]',
      actionable_points: JSON.stringify(POINTS),
    });
    expect(saved.run_ids).toEqual(['run-1']);
    expect(saved.actionable_points).toEqual(POINTS);
  });

  it('replaces every column of an existing row, run_ids included, and keeps its id', () => {
    createInsight(db, {
      id: 'ins-1',
      case_id: CASE_ID,
      run_ids: ['run-old'],
      strengths: 'old',
      weaknesses: 'old',
      actionable_points: 'old',
    });
    db.prepare("UPDATE insights SET generated_at = '2000-01-01 00:00:00' WHERE case_id = ?").run(
      CASE_ID,
    );
    const saved = saveInsight(db, CASE_ID, {
      run_ids: ['run-1', 'run-2'],
      strengths: '[]',
      weaknesses: '[]',
      actionable_points: JSON.stringify(POINTS),
    });
    expect(saved).toMatchObject({
      id: 'ins-1',
      run_ids: ['run-1', 'run-2'],
      strengths: '[]',
      weaknesses: '[]',
    });
    expect(rawColumn('actionable_points')).toBe(JSON.stringify(POINTS));
    expect(rawColumn('generated_at')).not.toBe('2000-01-01 00:00:00');
  });
});

describe('row mapping', () => {
  it('reads run_ids as an array in every read path', () => {
    createInsight(db, {
      id: 'ins-1',
      case_id: CASE_ID,
      run_ids: ['run-1'],
      strengths: '',
      weaknesses: '',
    });
    expect(getInsightByCaseId(db, CASE_ID)!.run_ids).toEqual(['run-1']);
    expect(listAllInsights(db)[0].run_ids).toEqual(['run-1']);
  });

  it('reads a run_ids column that is not a JSON array of strings as no runs', () => {
    createInsight(db, { id: 'ins-1', case_id: CASE_ID, strengths: '', weaknesses: '' });
    db.prepare("UPDATE insights SET run_ids = 'not json' WHERE case_id = ?").run(CASE_ID);
    expect(getInsightByCaseId(db, CASE_ID)!.run_ids).toEqual([]);
    db.prepare(`UPDATE insights SET run_ids = '{"a":1}' WHERE case_id = ?`).run(CASE_ID);
    expect(getInsightByCaseId(db, CASE_ID)!.run_ids).toEqual([]);
  });
});

describe('insight CRUD', () => {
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

  it('creates an insight', () => {
    const i = createInsight(db, {
      id: 'ins-1',
      case_id: 'case-1',
      run_ids: ['run-1'],
      strengths: 'Strong argumentation',
      weaknesses: 'Weak evidence on point X',
      actionable_points: ['Point X'],
    });
    expect(i.case_id).toBe('case-1');
    expect(i.strengths).toBe('Strong argumentation');
  });

  it('gets insight by case id', () => {
    createInsight(db, {
      id: 'ins-1',
      case_id: 'case-1',
      run_ids: ['run-1'],
      strengths: 'S',
      weaknesses: 'W',
      actionable_points: ['P'],
    });
    const found = getInsightByCaseId(db, 'case-1');
    expect(found).toBeDefined();
    expect(found?.run_ids).toEqual(['run-1']);
    expect(found?.actionable_points).toEqual(['P']);
  });

  it('updates an insight (upsert)', () => {
    const updated = updateInsight(db, 'case-1', {
      strengths: 'Updated strengths',
      weaknesses: 'Updated weaknesses',
    });
    expect(updated?.strengths).toBe('Updated strengths');
    expect(updated?.weaknesses).toBe('Updated weaknesses');
  });

  it('adds a run to insight run_ids', () => {
    createInsight(db, {
      id: 'ins-1',
      case_id: 'case-1',
      run_ids: ['run-1'],
      strengths: '',
      weaknesses: '',
      actionable_points: [],
    });
    const updated = addRunToInsight(db, 'case-1', 'run-2');
    expect(updated?.run_ids).toEqual(['run-1', 'run-2']);
  });

  it('deletes an insight', () => {
    createInsight(db, {
      id: 'ins-1',
      case_id: 'case-1',
      run_ids: [],
      strengths: '',
      weaknesses: '',
      actionable_points: [],
    });
    expect(deleteInsight(db, 'case-1')).toBe(true);
    expect(getInsightByCaseId(db, 'case-1')).toBeUndefined();
  });
});

describe('row mapping of actionable_points', () => {
  it('reads the stored JSON decoded, and legacy text that is not JSON as the raw text', () => {
    const db2 = freshTestDb();
    createCase(db2, {
      id: CASE_ID,
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-01-10',
    });
    createInsight(db2, {
      id: 'ins-1',
      case_id: CASE_ID,
      strengths: '[]',
      weaknesses: '[]',
      actionable_points: '[object Object]',
    });
    expect(getInsightByCaseId(db2, CASE_ID)!.actionable_points).toBe('[object Object]');
    updateInsight(db2, CASE_ID, { actionable_points: POINTS });
    expect(getInsightByCaseId(db2, CASE_ID)!.actionable_points).toEqual(POINTS);
  });
});
