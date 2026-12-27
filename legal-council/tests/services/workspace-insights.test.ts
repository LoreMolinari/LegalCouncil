// Insights service boundary (src/services/workspace.ts): generation, stale rows, language, and the
// read path the CLI and the local API share.

import { describe, it, expect, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { generateInsights, getInsightView } from '../../src/services/workspace.js';
import { ServiceError } from '../../src/services/errors.js';
import { toErrorResponse } from '../../src/api/http.js';
import { createInsight, getInsightByCaseId, updateInsight } from '../../src/db/insights.js';
import { createRun, updateRun } from '../../src/db/runs.js';
import { analyzeCaseInsights as analyze } from '../../src/services/insights.js';
import { openInsightsDb, seedCase, seedRun, ruling, CASE_ID } from '../core/insights/fixtures.js';

let db: Database.Database;

beforeEach(() => {
  db = openInsightsDb();
  seedCase(db);
  seedRun(db, CASE_ID, {
    id: 'run-001',
    subRuns: [
      {
        id: 'run-001-1',
        normalized: 'favourable',
        ruling: ruling(
          'Pagamento non ricevuto.',
          'Art. 1218 c.c. inadempimento provato.',
          'Il Tribunale accoglie la domanda e condanna Beta Esempio.',
        ),
      },
      {
        id: 'run-001-2',
        normalized: 'unfavourable',
        ruling: ruling('Dati parziali.', 'Art. 2697 c.c.', 'Il Tribunale rigetta la domanda.'),
      },
    ],
  });
});

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

/** A row left by an earlier generation, describing a run that no longer qualifies. */
function seedStaleRow(): void {
  createInsight(db, {
    id: 'ins-stale',
    case_id: CASE_ID,
    run_ids: ['run-old'],
    strengths: '[]',
    weaknesses: '[]',
    actionable_points: '[]',
  });
}

function templateResult() {
  return analyze(db, CASE_ID).result;
}

describe('generateInsights', () => {
  it('stores and returns structured insights for a case with completed runs', () => {
    const view = generateInsights(db, CASE_ID);
    expect(view.case_id).toBe(CASE_ID);
    expect(view.run_ids).toEqual(['run-001']);
    expect(Array.isArray(view.strengths)).toBe(true);
    expect(Array.isArray(view.actionable_points)).toBe(true);
  });

  it('returns the same structured values on regeneration, and getInsightView reads them back', () => {
    const first = generateInsights(db, CASE_ID);
    const second = generateInsights(db, CASE_ID);
    const result = templateResult();
    expect(result.actionablePoints.length).toBeGreaterThan(0);
    for (const view of [first, second, getInsightView(db, CASE_ID)!]) {
      expect(view.strengths).toEqual(result.strengths);
      expect(view.weaknesses).toEqual(result.weaknesses);
      expect(view.actionable_points).toEqual(result.actionablePoints);
    }
  });

  it('replaces the run_ids of an existing row with exactly the completed runs it analyzed', () => {
    seedStaleRow();
    seedRun(db, CASE_ID, {
      id: 'run-002',
      status: 'stopped',
      subRuns: [{ id: 'run-002-1', normalized: 'partial', ruling: ruling('F.', 'D.', 'Dispone.') }],
    });
    // Completed, but with no simulated sub-run to analyze.
    createRun(db, {
      id: 'run-004',
      case_id: CASE_ID,
      procedure_id: 'civil_ordinary',
      procedure_version: '2',
      n_runs: 1,
      axes_json: '[]',
    });
    updateRun(db, 'run-004', { status: 'completed' });
    const view = generateInsights(db, CASE_ID);
    expect(view.run_ids).toEqual(['run-001']);
    expect(getInsightByCaseId(db, CASE_ID)!.run_ids).toEqual(['run-001']);
  });

  it('deletes a pre-existing row and raises a precondition error when no run is completed', () => {
    seedStaleRow();
    updateRun(db, 'run-001', { status: 'stopped' });

    const err = caught(() => generateInsights(db, CASE_ID));
    expect(err).toBeInstanceOf(ServiceError);
    expect((err as ServiceError).code).toBe('precondition');
    expect((err as ServiceError).message).toMatch(/Run a simulation/);
    expect(getInsightByCaseId(db, CASE_ID)).toBeUndefined();
  });

  it.each(['errored', 'completed'])(
    'clears stale insights when the %s child has no outcome evidence',
    (status) => {
      db.prepare("DELETE FROM runs WHERE parent_run_id = 'run-001'").run();
      createRun(db, {
        id: 'run-003',
        case_id: CASE_ID,
        procedure_id: 'civil_ordinary',
        procedure_version: '2',
        n_runs: 1,
        axes_json: '[]',
      });
      updateRun(db, 'run-003', { status: 'completed' });
      createRun(db, {
        id: 'run-003-1',
        case_id: CASE_ID,
        procedure_id: 'civil_ordinary',
        procedure_version: '2',
        n_runs: 1,
        axes_json: '[]',
      });
      db.prepare(
        "UPDATE runs SET parent_run_id = 'run-003', status = ? WHERE id = 'run-003-1'",
      ).run(status);
      seedStaleRow();

      const err = caught(() => generateInsights(db, CASE_ID));
      expect(err).toBeInstanceOf(ServiceError);
      expect((err as ServiceError).code).toBe('precondition');
      expect((err as ServiceError).message).toMatch(/no simulated outcomes/);
      expect(getInsightByCaseId(db, CASE_ID)).toBeUndefined();
      expect(getInsightView(db, CASE_ID)).toBeNull();
    },
  );

  it('maps the precondition error to HTTP 409 in the API', () => {
    generateInsights(db, CASE_ID);
    updateRun(db, 'run-001', { status: 'errored' });
    const mapped = toErrorResponse(caught(() => generateInsights(db, CASE_ID)));
    expect(mapped.status).toBe(409);
    expect(mapped.body.error.code).toBe('precondition_failed');
  });
});

describe('getInsightView', () => {
  it('returns null when no insights are stored', () => {
    expect(getInsightView(db, CASE_ID)).toBeNull();
  });

  it('reads an unparseable stored row as absent instead of throwing', () => {
    updateInsight(db, CASE_ID, {
      strengths: '[object Object]\n\n[object Object]',
      weaknesses: '[]',
      actionable_points: '[]',
    });
    expect(() => getInsightView(db, CASE_ID)).not.toThrow();
    expect(getInsightView(db, CASE_ID)).toBeNull();
  });

  it('reads an unparseable actionable_points column as absent too', () => {
    updateInsight(db, CASE_ID, {
      strengths: '[]',
      weaknesses: '[]',
      actionable_points: 'not json',
    });
    expect(getInsightView(db, CASE_ID)).toBeNull();
  });

  it('heals a row an earlier version double-encoded', () => {
    const points = [{ id: 'a1', title: 'Depositare la memoria' }];
    const strengths = [{ id: 's1', title: 'Prova documentale' }];
    createInsight(db, {
      id: 'ins-legacy',
      case_id: CASE_ID,
      run_ids: ['run-001'],
      strengths: JSON.stringify(JSON.stringify(strengths)),
      weaknesses: '[]',
      actionable_points: JSON.stringify(JSON.stringify(points)),
    });
    const view = getInsightView(db, CASE_ID)!;
    expect(view.strengths).toEqual(strengths);
    expect(view.weaknesses).toEqual([]);
    expect(view.actionable_points).toEqual(points);
  });

  it('keeps a JSON string that is plain text as that text', () => {
    createInsight(db, {
      id: 'ins-text',
      case_id: CASE_ID,
      strengths: '"testo"',
      weaknesses: '[]',
      actionable_points: '[]',
    });
    expect(getInsightView(db, CASE_ID)!.strengths).toBe('testo');
  });

  it('raises not_found for an unknown case', () => {
    const err = caught(() => getInsightView(db, 'no-such-case'));
    expect((err as ServiceError).code).toBe('not_found');
  });
});
