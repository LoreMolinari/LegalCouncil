/**
 * Persisting the end of a launch: the sub-run outcomes and the run's final status.
 * Outcome labels are normalised here, so an unknown label from the engine is stored as
 * not_applicable rather than rejected.
 */

import type Database from 'better-sqlite3';
import { insertOutcomes, finishRun, listChildRuns } from '../db/runs.js';
import { sumCostEventsForRun } from '../db/cost-events.js';
import { nowIso } from '../db/utils.js';
import type { RunOutcomeLabel, RunStatus } from '../db/types.js';
import type { RunResult, Sentenza } from '../types/engine.js';
import { redactForStorage } from '../core/redact.js';

/** Every value run_outcomes.normalized_outcome stores. A Record, so a new RunOutcomeLabel must be listed. */
const STORED_OUTCOMES: Readonly<Record<RunOutcomeLabel, true>> = {
  favourable: true,
  partial: true,
  unfavourable: true,
  not_applicable: true,
};

/** The result of one launch as the caller sees it. */
export interface LaunchOutcome {
  runId: string;
  status: RunStatus;
  total_spend_usd: number;
  outcome_count: number;
  error_message: string | null;
}

export function finishLaunch(
  db: Database.Database,
  runId: string,
  status: RunStatus,
  results: RunResult[],
  errorMessage: string | null,
  preserveCompleted = false,
): LaunchOutcome {
  const completedIds = preserveCompleted
    ? new Set(
        listChildRuns(db, runId)
          .filter((child) => child.status === 'completed')
          .map((child) => child.id),
      )
    : new Set<string>();
  insertOutcomes(
    db,
    results
      .filter((r) => !completedIds.has(r.run_id))
      .map((r) => ({
        id: r.run_id,
        run_id: runId,
        procedure_id: r.sentenza.procedure_id ?? '',
        fatti: r.sentenza.fatti ?? '',
        diritto: r.sentenza.diritto ?? '',
        motivazione: r.sentenza.motivazione ?? '',
        dispositivo: r.sentenza.dispositivo ?? '',
        normalized_outcome: normaliseOutcome(r.sentenza),
        penal_outcome_json: r.sentenza.penal_part ? JSON.stringify(r.sentenza.penal_part) : null,
        total_spend_usd: r.total_spend_usd,
        generated_at: nowIso(),
      })),
  );
  finishRun(db, runId, status, errorMessage, results, preserveCompleted);

  return {
    runId,
    status,
    total_spend_usd: listChildRuns(db, runId).reduce(
      (sum, child) => sum + sumCostEventsForRun(db, child.id),
      0,
    ),
    outcome_count: results.length,
    error_message: errorMessage,
  };
}

function normaliseOutcome(sentenza: Sentenza): RunOutcomeLabel {
  const value = sentenza.normalized_outcome;
  return isRunOutcomeLabel(value) ? value : 'not_applicable';
}

function isRunOutcomeLabel(value: string): value is RunOutcomeLabel {
  return Object.hasOwn(STORED_OUTCOMES, value);
}

/** An error message as stored: redacted, never a raw exception dump. */
export function sanitiseMessage(err: unknown): string {
  return redactForStorage(err instanceof Error ? err.message : String(err));
}
