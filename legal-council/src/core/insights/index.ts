// ─── Insights Engine — Entry Point ──────────────────────────────────────────
// analyze() is the only entry point. It reads the simulated sub-runs of a case and derives
// strengths, weaknesses and actionable points. The service stores exactly those three values
// (db/insights.ts); the CLI and API read them back.
//
// Preliminary analysis, not legal advice.

import { analyzeStrengthsAndWeaknesses } from './strength-weakness.js';
import { generateActionablePoints, sortActionablePoints } from './actionable-points.js';
import type { AggregationState, InsightResult } from './types.js';

/** What analyze() returns. */
export interface AnalysisOutput {
  result: InsightResult;
  /** The simulated sub-runs the analysis read. Empty when there was nothing to analyze. */
  analyzedRunIds: string[];
}

/**
 * Derive insights from already-loaded run evidence. Database reads belong in the service layer.
 */
export function analyze(aggregation: AggregationState): AnalysisOutput {
  if (aggregation.outcomes.length === 0) {
    return {
      result: { strengths: [], weaknesses: [], actionablePoints: [] },
      analyzedRunIds: [],
    };
  }

  const { strengths, weaknesses } = analyzeStrengthsAndWeaknesses(aggregation);
  const actionablePoints = sortActionablePoints(
    generateActionablePoints(aggregation, strengths, weaknesses),
  );

  return {
    result: { strengths, weaknesses, actionablePoints },
    analyzedRunIds: aggregation.outcomes.map((outcome) => outcome.runId),
  };
}

export type { InsightResult, Strength, Weakness, ActionablePoint, Timeline } from './types.js';
