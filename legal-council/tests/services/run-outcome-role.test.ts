/**
 * Stored outcome labels are oriented to the claim or accusation. Every user-facing read (run
 * results, comparison, export, insights) shows the label for the case's side, inverted exactly
 * once for a defence role and unchanged for a claimant.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createCase } from '../../src/db/cases.js';
import type { CaseRole, ProcedureType } from '../../src/types/domain.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { compareRuns, getRunResults, listOutcomes } from '../../src/services/run-reads.js';
import { exportRun } from '../../src/services/run-export.js';
import { aggregateRuns } from '../../src/services/insight-aggregation.js';
import { openInsightsDb, ruling, seedRun } from '../core/insights/fixtures.js';

const registry = new LaunchRegistry();
let db: Database.Database;

/** A case of `role` with one run whose sub-runs store a granted claim and a partial ruling. */
function seedRoleCase(role: CaseRole, procedure: ProcedureType = 'civil'): string {
  const caseId = `case-${role}`;
  createCase(db, {
    id: caseId,
    procedure_type: procedure,
    role,
    proceeding_start_date: '2024-01-15',
  });
  seedRun(db, caseId, {
    id: `run-${role}`,
    subRuns: [
      {
        id: `run-${role}-1`,
        normalized: 'favourable',
        ruling: ruling('Fatti.', 'Diritto.', 'Il Tribunale accoglie la domanda.'),
      },
      {
        id: `run-${role}-2`,
        normalized: 'partial',
        ruling: ruling('Fatti.', 'Diritto.', 'Accoglie in parte la domanda.'),
      },
    ],
  });
  return `run-${role}`;
}

beforeEach(() => {
  db = openInsightsDb();
});

describe('outcome labels on user-facing reads', () => {
  it.each([
    ['attore', 'civil', ['favourable', 'partial']],
    ['resistente', 'civil', ['unfavourable', 'partial']],
    ['difesa', 'penal', ['unfavourable', 'partial']],
  ] as const)('shows a %s (%s) case the label for its side', async (role, procedure, expected) => {
    const runId = seedRoleCase(role, procedure);
    const labels = (outcomes: Array<{ normalized_outcome: string }>) =>
      outcomes.map((o) => o.normalized_outcome);

    expect(labels(listOutcomes(db, runId))).toEqual(expected);
    expect(labels(getRunResults(db, runId, registry).outcomes)).toEqual(expected);
    expect(labels(compareRuns(db, runId, runId, registry).left.outcomes)).toEqual(expected);

    const json = await exportRun(db, runId, 'json', registry);
    expect(labels(JSON.parse(json.content).outcomes)).toEqual(expected);
    const ndjson = await exportRun(db, runId, 'ndjson', registry);
    const rows = ndjson.content
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(labels(rows.filter((row) => row.type === 'outcome'))).toEqual(expected);
    const md = await exportRun(db, runId, 'md', registry);
    expect(md.content).toContain(`**Esito normalizzato:** ${expected[0]}`);
    const txt = await exportRun(db, runId, 'txt', registry);
    expect(txt.content).toContain(`Sentenza ${runId}-1: ${expected[0]}`);

    // Insights read the stored row themselves and must not invert a second time.
    const insights = aggregateRuns(db, `case-${role}`).outcomes;
    expect(insights.find((o) => o.runId === `${runId}-1`)?.normalized).toBe(expected[0]);
    expect(insights.find((o) => o.runId === `${runId}-2`)?.normalized).toBe(expected[1]);
  });

  it('keeps a stored not_applicable label as it is', () => {
    const runId = seedRoleCase('resistente');
    db.prepare("UPDATE run_outcomes SET normalized_outcome = 'not_applicable' WHERE id = ?").run(
      `${runId}-1`,
    );
    expect(listOutcomes(db, runId)[0].normalized_outcome).toBe('not_applicable');
  });
});
