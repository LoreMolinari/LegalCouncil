// ─── Insights service: analyze(db, caseId, options) ─────────────────────────
// Drives the module through its interface only. The database is an in-memory
// SQLite seeded through the db layer (runs, transcripts) plus run_outcomes rows.

import { describe, it, expect, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { analyzeCaseInsights as analyze } from '../../../src/services/insights.js';
import { openInsightsDb, seedCase, seedRun, ruling, CASE_ID } from './fixtures.js';

const FAVOURABLE = ruling(
  'Alfa Esempio Srl ha pagato € 15.000 senza ricevere i dati.',
  'Art. 1218 c.c.: inadempimento provato dalla documentazione.',
  'Il Tribunale accoglie la domanda e condanna Beta Esempio al risarcimento del danno.',
);
const PARTIAL = ruling(
  'Dati parziali consegnati.',
  'Art. 2697 c.c. prova documentale incompleta.',
  "Il Tribunale dispone un'istruzione integrativa.",
);
const UNFAVOURABLE = ruling(
  'Il guasto server è stato documentato.',
  'Forza maggiore e insufficienza probatoria.',
  'Il Tribunale rigetta la domanda attorea.',
);

let db: Database.Database;

function seedThreeRuns(): void {
  seedRun(db, CASE_ID, {
    id: 'run-001',
    subRuns: [
      { id: 'run-001-1', normalized: 'favourable', ruling: FAVOURABLE, spendUsd: 2 },
      { id: 'run-001-2', normalized: 'favourable', ruling: FAVOURABLE, spendUsd: 2 },
    ],
  });
  seedRun(db, CASE_ID, {
    id: 'run-002',
    subRuns: [{ id: 'run-002-1', normalized: 'partial', ruling: PARTIAL, spendUsd: 3 }],
  });
}

beforeEach(() => {
  db = openInsightsDb();
  seedCase(db);
});

describe('aggregation', () => {
  it('counts the sub-runs of completed runs and returns them as analyzed', () => {
    seedThreeRuns();
    const { analyzedRunIds, result } = analyze(db, CASE_ID);
    expect(analyzedRunIds.sort()).toEqual(['run-001-1', 'run-001-2', 'run-002-1']);
    expect(result.strengths.length).toBeGreaterThan(0);
  });
  it('returns an empty result when the case has no completed runs', () => {
    expect(analyze(db, CASE_ID)).toEqual({
      result: { strengths: [], weaknesses: [], actionablePoints: [] },
      analyzedRunIds: [],
    });
  });

  it('ignores runs that are not completed', () => {
    seedRun(db, CASE_ID, {
      id: 'run-stopped',
      status: 'stopped',
      subRuns: [{ id: 'run-stopped-1', normalized: 'unfavourable', ruling: UNFAVOURABLE }],
    });
    seedThreeRuns();
    const { result } = analyze(db, CASE_ID);
    expect(result.weaknesses.map((w) => w.title)).not.toContain('Rischio di rigetto della domanda');
  });

  it('limits the analysis to the given user-visible runs', () => {
    seedThreeRuns();
    expect(analyze(db, CASE_ID, { parentRunIds: ['run-002'] }).analyzedRunIds).toEqual([
      'run-002-1',
    ]);
    expect(analyze(db, CASE_ID, { parentRunIds: [] }).analyzedRunIds).toEqual([]);
  });
});

describe('strengths and weaknesses', () => {
  it('identifies strengths from favourable rulings', () => {
    seedThreeRuns();
    const { result } = analyze(db, CASE_ID);
    const titles = result.strengths.map((s) => s.title);
    expect(titles).toContain('Posizione giuridicamente fondata');
    expect(titles).toContain('Riconoscimento del danno');
    for (const s of result.strengths) {
      expect(s.id).toMatch(/^str-\d+$/);
      expect(s.legalBasis).toMatch(/c\.c\.|c\.p\.c\./);
      expect(['ALTO', 'MEDIO', 'BASSO']).toContain(s.confidence);
    }
  });

  it('identifies weaknesses from unfavourable rulings, with a risk and a mitigation', () => {
    seedRun(db, CASE_ID, {
      id: 'run-010',
      subRuns: [
        { id: 'run-010-1', normalized: 'unfavourable', ruling: UNFAVOURABLE },
        { id: 'run-010-2', normalized: 'unfavourable', ruling: UNFAVOURABLE },
      ],
    });
    const { result } = analyze(db, CASE_ID);
    const rejection = result.weaknesses.find((w) => w.title === 'Rischio di rigetto della domanda');
    expect(rejection).toBeDefined();
    expect(rejection!.id).toMatch(/^weak-\d+$/);
    expect(['low', 'medium', 'high', 'critical']).toContain(rejection!.risk);
    expect(rejection!.mitigation.length).toBeGreaterThan(0);
  });

  it('deduplicates by title', () => {
    seedThreeRuns();
    const { result } = analyze(db, CASE_ID);
    const titles = result.strengths.map((s) => s.title);
    expect(new Set(titles).size).toBe(titles.length);
  });
});

describe('actionable points', () => {
  it('produces points with a known timeline and sorts immediate actions first', () => {
    seedThreeRuns();
    seedRun(db, CASE_ID, {
      id: 'run-010',
      subRuns: [{ id: 'run-010-1', normalized: 'unfavourable', ruling: UNFAVOURABLE }],
    });
    const { result } = analyze(db, CASE_ID);
    expect(result.actionablePoints.length).toBeGreaterThan(0);
    const order = { immediate: 0, 'short-term': 1, 'medium-term': 2 } as const;
    const ranks = result.actionablePoints.map((p) => order[p.timeline]);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    for (const p of result.actionablePoints) {
      expect(p.id).toMatch(/^action-/);
      expect(p.description.length).toBeGreaterThan(0);
    }
  });
});
