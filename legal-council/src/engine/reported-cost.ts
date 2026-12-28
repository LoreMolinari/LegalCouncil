/**
 * The most one provider-reported cost counts for. A larger figure is recorded as this much, never
 * dropped: it still stops a run at its cap, and sums of recorded costs stay finite.
 */
export const MAX_REPORTED_COST_USD = 1e9;
