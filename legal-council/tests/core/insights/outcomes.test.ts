// The aggregator reads the structured outcome the run coordinator stored (run_outcomes):
// normalized outcome, text and spend. Transcript keyword matching is only the fallback for
// runs recorded before run_outcomes existed.

import { describe, it, expect, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { aggregateRuns } from '../../../src/services/insight-aggregation.js';
import { createCase } from '../../../src/db/cases.js';
import type { CaseRole } from '../../../src/types/domain.js';
import { openInsightsDb, seedCase, seedRun, ruling, CASE_ID } from './fixtures.js';

let db: Database.Database;

beforeEach(() => {
  db = openInsightsDb();
  seedCase(db);
});

describe('aggregation reads stored outcomes', () => {
  it('uses the stored normalized outcome, not the transcript keyword, when they disagree', () => {
    // The transcript text says "rigetta" (keyword: unfavourable) but the stored outcome is favourable.
    seedRun(db, CASE_ID, {
      id: 'run-a',
      subRuns: [
        {
          id: 'run-a-1',
          normalized: 'favourable',
          spendUsd: 2.5,
          ruling: ruling('Fatti.', 'Diritto.', 'Il Tribunale rigetta la domanda.'),
        },
        {
          id: 'run-a-2',
          normalized: 'partial',
          spendUsd: 3.5,
          ruling: ruling('Fatti.', 'Diritto.', 'Il Tribunale rigetta la domanda.'),
        },
      ],
    });
    const agg = aggregateRuns(db, CASE_ID);
    expect(agg.outcomes.map((o) => o.normalized).sort()).toEqual(['favourable', 'partial']);
    expect(agg.outcomeDistribution).toEqual({ favourable: 1, partial: 1 });
  });

  it('sums the recorded spend of the simulated runs instead of reporting zero', () => {
    seedRun(db, CASE_ID, {
      id: 'run-b',
      subRuns: [
        {
          id: 'run-b-1',
          normalized: 'favourable',
          spendUsd: 2.5,
          ruling: ruling('Fatti.', 'Diritto.', 'Accoglie.'),
        },
        {
          id: 'run-b-2',
          normalized: 'favourable',
          spendUsd: 3.5,
          ruling: ruling('Fatti.', 'Diritto.', 'Accoglie.'),
        },
      ],
    });
    const agg = aggregateRuns(db, CASE_ID);
    expect(agg.totalSpend).toBeCloseTo(6);
    expect(agg.outcomes.map((o) => o.runCost).sort()).toEqual([2.5, 3.5]);
  });

  it('falls back to the transcript for a run that has no outcome row, with no recorded spend', () => {
    seedRun(db, CASE_ID, {
      id: 'run-c',
      subRuns: [
        {
          id: 'run-c-1',
          normalized: 'partial',
          ruling: ruling('Fatti.', 'Diritto.', 'Il Tribunale rigetta la domanda.'),
        },
      ],
    });
    db.prepare('DELETE FROM run_outcomes WHERE id = ?').run('run-c-1');
    const agg = aggregateRuns(db, CASE_ID);
    expect(agg.outcomes[0].normalized).toBe('unfavourable');
    expect(agg.totalSpend).toBe(0);
  });

  it('classifies an unclassified stored label (not_applicable) from the outcome text, keeping its spend', () => {
    seedRun(db, CASE_ID, {
      id: 'run-e',
      subRuns: [
        {
          id: 'run-e-1',
          normalized: 'partial',
          spendUsd: 4,
          ruling: ruling('Fatti.', 'Diritto.', 'Il Tribunale rigetta la domanda.'),
        },
      ],
    });
    db.prepare("UPDATE run_outcomes SET normalized_outcome = 'not_applicable' WHERE id = ?").run(
      'run-e-1',
    );
    const agg = aggregateRuns(db, CASE_ID);
    expect(agg.outcomes[0].normalized).toBe('unfavourable');
    expect(agg.totalSpend).toBe(4);
  });

  it.each([
    ['resistente', 'civil', 'unfavourable', 'Il Tribunale rigetta la domanda.', 'favourable'],
    ['resistente', 'civil', 'favourable', 'Accoglie la domanda.', 'unfavourable'],
    ['difesa', 'penal', 'not_applicable', 'Assolve l’imputato.', 'favourable'],
    ['difesa', 'penal', 'not_applicable', 'Condanna l’imputato.', 'unfavourable'],
    ['parte_civile', 'penal', 'not_applicable', 'Condanna l’imputato.', 'favourable'],
    ['attore', 'civil', 'not_applicable', 'Non è accertato alcun danno.', 'unfavourable'],
  ] as const)(
    'labels a %s (%s) outcome stored as %s with %j as %s',
    (role, procedure, stored, dispositivo, expected) => {
      const caseId = `case-${role}`;
      createCase(db, {
        id: caseId,
        procedure_type: procedure,
        role: role as CaseRole,
        proceeding_start_date: '2023-01-10',
      });
      seedRun(db, caseId, {
        id: `run-${role}`,
        subRuns: [
          {
            id: `run-${role}-1`,
            normalized: 'partial',
            ruling: ruling('Fatti.', 'Diritto.', dispositivo),
          },
        ],
      });
      db.prepare('UPDATE run_outcomes SET normalized_outcome = ? WHERE id = ?').run(
        stored,
        `run-${role}-1`,
      );
      expect(aggregateRuns(db, caseId).outcomes[0].normalized).toBe(expected);
    },
  );

  it('aggregates only the sub-runs of the given user-visible runs', () => {
    seedRun(db, CASE_ID, {
      id: 'run-f',
      subRuns: [
        { id: 'run-f-1', normalized: 'favourable', ruling: ruling('F.', 'D.', 'Accoglie.') },
      ],
    });
    seedRun(db, CASE_ID, {
      id: 'run-g',
      subRuns: [{ id: 'run-g-1', normalized: 'partial', ruling: ruling('F.', 'D.', 'Dispone.') }],
    });
    expect(
      aggregateRuns(db, CASE_ID, { parentRunIds: ['run-g'] }).outcomes.map((o) => o.runId),
    ).toEqual(['run-g-1']);
  });
});
