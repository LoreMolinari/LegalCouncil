/**
 * Insights of a case: generated from its completed runs and stored as the three JSON columns the
 * CLI and the API read back. A stored row whose columns do not parse reads as absent.
 */

import type Database from 'better-sqlite3';
import { deleteInsight, getInsightByCaseId, saveInsight } from '../db/insights.js';
import { getRunById, listCompletedTopLevelRunIds } from '../db/runs.js';
import type { Insight } from '../db/types.js';
import { analyze, type AnalysisOutput } from '../core/insights/index.js';
import { aggregateRuns } from './insight-aggregation.js';
import { ServiceError } from './errors.js';
import { getCaseOrThrow } from './cases.js';

/** Marker for a stored insight column that does not parse as JSON. */
const UNPARSEABLE = Symbol('unparseable');
/** Structured insights for a case, as the API returns them and the CLI prints them. */
export interface InsightView {
  id: string;
  case_id: string;
  /** The completed user-visible runs the stored analysis read. */
  run_ids: string[];
  /** Parsed JSON (an array of strengths for rows this version wrote). */
  strengths: unknown;
  /** Parsed JSON (an array of weaknesses for rows this version wrote). */
  weaknesses: unknown;
  /** Parsed JSON (an array of actionable points for rows this version wrote). */
  actionable_points: unknown;
  generated_at: string;
}

/** Options for selecting completed top-level runs to include in an analysis. */
interface AnalysisOptions {
  parentRunIds?: readonly string[];
}

/** Read persisted evidence and derive insights through the pure core analysis module. */
export function analyzeCaseInsights(
  db: Database.Database,
  caseId: string,
  options: AnalysisOptions = {},
): AnalysisOutput {
  return analyze(aggregateRuns(db, caseId, options));
}

/**
 * Decode one stored insight column. Returns UNPARSEABLE when the text is not JSON.
 * Heals rows an earlier version double-encoded: when the JSON is itself a string holding a JSON
 * array or object, the inner value is returned.
 */
function parseStoredInsightValue(stored: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    // Legacy free text (e.g. "[object Object]"): the caller reads the row as absent.
    return UNPARSEABLE;
  }
  if (typeof parsed !== 'string') return parsed;
  try {
    const inner: unknown = JSON.parse(parsed);
    return inner !== null && typeof inner === 'object' ? inner : parsed;
  } catch {
    // A JSON string literal that is plain text, not double-encoded JSON: keep the text.
    return parsed;
  }
}

/** The view of a stored row, or null when one of its columns does not parse. */
function toInsightView(insight: Insight): InsightView | null {
  const strengths = parseStoredInsightValue(insight.strengths);
  const weaknesses = parseStoredInsightValue(insight.weaknesses);
  // The db layer decoded the column once; a string here is text the caller stored as JSON.
  const actionablePoints =
    typeof insight.actionable_points === 'string'
      ? parseStoredInsightValue(insight.actionable_points)
      : insight.actionable_points;
  if (strengths === UNPARSEABLE || weaknesses === UNPARSEABLE || actionablePoints === UNPARSEABLE)
    return null;
  return {
    id: insight.id,
    case_id: insight.case_id,
    run_ids: insight.run_ids,
    strengths,
    weaknesses,
    actionable_points: actionablePoints,
    generated_at: insight.generated_at,
  };
}

/**
 * Structured insights for a case, or null when none is stored. A row whose
 * columns do not parse is read as absent: no migration rewrites it, and the
 * next generation replaces it.
 */
export function getInsightView(db: Database.Database, caseId: string): InsightView | null {
  getCaseOrThrow(db, caseId);
  const insight = getInsightByCaseId(db, caseId);
  return insight ? toInsightView(insight) : null;
}

/**
 * Generate insights from the case's completed runs and store them, replacing the stored
 * row (run_ids become exactly the completed runs analyzed).
 *
 * When there is nothing to analyze (no completed run, or completed runs without a simulated
 * outcome), the stored insights for the case are deleted, since they would describe runs that no
 * longer qualify, and a precondition error is raised.
 */
export function generateInsights(db: Database.Database, caseId: string): InsightView {
  getCaseOrThrow(db, caseId);
  const completedIds = listCompletedTopLevelRunIds(db, caseId);
  if (completedIds.length === 0) {
    deleteInsight(db, caseId);
    throw new ServiceError(
      'precondition',
      'The case has no completed simulation runs. Run a simulation before generating insights.',
    );
  }

  const { result, analyzedRunIds } = analyzeCaseInsights(db, caseId, {
    parentRunIds: completedIds,
  });
  const analyzedParents = new Set(
    analyzedRunIds
      .map((subRunId) => getRunById(db, subRunId)?.parent_run_id)
      .filter((id): id is string => typeof id === 'string'),
  );
  const runIds = completedIds.filter((id) => analyzedParents.has(id));
  if (runIds.length === 0) {
    deleteInsight(db, caseId);
    throw new ServiceError(
      'precondition',
      'The completed runs of this case have no simulated outcomes to analyze. Run a new simulation, then generate insights again.',
    );
  }

  const stored = saveInsight(db, caseId, {
    run_ids: runIds,
    strengths: JSON.stringify(result.strengths),
    weaknesses: JSON.stringify(result.weaknesses),
    actionable_points: JSON.stringify(result.actionablePoints),
  });
  const view = toInsightView(stored);
  if (!view) throw new Error(`Insights stored for case ${caseId} do not read back as JSON`);
  return view;
}
