// ─── Insights test fixtures ─────────────────────────────────────────────────
// Seeds an in-memory database through the db layer (cases, runs, transcripts).
// Sub-run ('<run>-<n>') parentage and run_outcomes rows are not exposed by the
// db layer yet, so they are written with SQL here.

import Database from 'better-sqlite3';
import { applyMigrations } from '../../../src/db/migrations.js';
import { createCase } from '../../../src/db/cases.js';
import { createRun, updateRun } from '../../../src/db/runs.js';
import { appendTranscriptFixture } from '../../helpers/db-fixtures.js';

export function openInsightsDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db);
  return db;
}

export const CASE_ID = 'case-alfa';

export function seedCase(db: Database.Database, id: string = CASE_ID): void {
  createCase(db, {
    id,
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2023-01-10',
  });
}

export interface SeedSubRun {
  /** Sub-run id, e.g. "run-001-1". */
  id: string;
  /** Text of the final ruling transcript (FATTI / DIRITTO / DISPOSITIVO sections). */
  ruling: string;
  /** Normalized outcome stored in run_outcomes. */
  normalized: 'favourable' | 'partial' | 'unfavourable';
  spendUsd?: number;
}

export interface SeedRun {
  /** User-visible run id. */
  id: string;
  status?: 'completed' | 'stopped' | 'errored' | 'running' | 'pending';
  subRuns: SeedSubRun[];
  axes?: Array<{ kind: string; effective_value: string }>;
}

/** Create a user-visible run with its simulated sub-runs, outcomes and ruling transcripts. */
export function seedRun(db: Database.Database, caseId: string, run: SeedRun): void {
  const axes = run.axes ?? [{ kind: 'judge', effective_value: 'Measured' }];
  createRun(db, {
    id: run.id,
    case_id: caseId,
    procedure_id: 'civil_ordinary',
    procedure_version: '2',
    n_runs: run.subRuns.length,
    axes_json: JSON.stringify(axes),
  });
  updateRun(db, run.id, { status: run.status ?? 'completed' });

  for (const sub of run.subRuns) {
    createRun(db, {
      id: sub.id,
      case_id: caseId,
      procedure_id: 'civil_ordinary',
      procedure_version: '2',
      n_runs: 1,
      axes_json: JSON.stringify(axes),
    });
    db.prepare('UPDATE runs SET parent_run_id = ?, status = ? WHERE id = ?').run(
      run.id,
      run.status ?? 'completed',
      sub.id,
    );

    appendTranscriptFixture(db, {
      run_id: sub.id,
      actor: 'giudice',
      act_type: 'ruling',
      content: sub.ruling,
      is_ai_generated: true,
    });

    db.prepare(
      `INSERT INTO run_outcomes (id, run_id, procedure_id, fatti, diritto, motivazione, dispositivo,
        normalized_outcome, penal_outcome_json, total_spend_usd, generated_at)
      VALUES (?, ?, 'civil_ordinary', '', '', '', ?, ?, NULL, ?, datetime('now'))`,
    ).run(sub.id, run.id, sub.ruling, sub.normalized, sub.spendUsd ?? 1);
  }
}

/** Build a ruling text with the sections the aggregator's extractor looks for. */
export function ruling(fatti: string, diritto: string, dispositivo: string): string {
  return `FATTI: ${fatti}\n\nDIRITTO: ${diritto}\n\nDISPOSITIVO: ${dispositivo}`;
}
