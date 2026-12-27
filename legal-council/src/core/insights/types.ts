// ─── Insights Types ─────────────────────────────────────────────────────────
// Preliminary analysis, not legal advice. Consult a qualified attorney for binding counsel.

export type ConfidenceLevel = 'ALTO' | 'MEDIO' | 'BASSO';

export type Timeline = 'immediate' | 'short-term' | 'medium-term';

export interface Strength {
  /** Stable unique id (e.g. "str-1") */
  id: string;
  title: string;
  description: string;
  /** Legal basis citation (e.g. "Art. 1218 c.c. — Responsabilità contrattuale") */
  legalBasis: string;
  confidence: ConfidenceLevel;
}

export interface Weakness {
  /** Stable unique id (e.g. "weak-1") */
  id: string;
  title: string;
  description: string;
  risk: 'low' | 'medium' | 'high' | 'critical';
  mitigation: string;
}

export interface ActionablePoint {
  /** Stable unique id (e.g. "action-001") */
  id: string;
  title: string;
  description: string;
  timeline: Timeline;
  confidence: ConfidenceLevel;
  /** Rough cost estimate in USD */
  costEstimate?: number;
}

/** What analyze() returns and the service stores (strengths, weaknesses, actionable_points). */
export interface InsightResult {
  strengths: Strength[];
  weaknesses: Weakness[];
  actionablePoints: ActionablePoint[];
}

// ─── Aggregation state (internal) ───────────────────────────────────────────

/** One completed simulated sub-run's outcome, as aggregation reads it. */
export interface RunOutcomeRecord {
  runId: string;
  /** "favourable", "partial" or "unfavourable" */
  normalized: string;
  dispositivo: string;
  diritto: string;
  runCost: number;
}

export interface AggregationState {
  outcomes: RunOutcomeRecord[];
  runCount: number;
  totalSpend: number;
  /** Count per normalized outcome */
  outcomeDistribution: Record<string, number>;
}
