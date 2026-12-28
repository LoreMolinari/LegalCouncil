/**
 * The most one provider-reported cost counts for. A larger figure is recorded as this much, never
 * dropped: it still stops a run at its cap, and sums of recorded costs stay finite.
 */
const MAX_REPORTED_COST_USD = 1e9;

/** The cost in an x-litellm-response-cost header, or undefined when it is not a decimal amount. */
export function parseReportedCost(header: string | null | undefined): number | undefined {
  const value = header?.trim() ?? '';
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) return undefined;
  const amount = Number(value);
  // Too small for a number: unknown, not free.
  if (amount === 0 && /[1-9]/.test(value.split(/[eE]/)[0]!)) return undefined;
  return Math.min(amount, MAX_REPORTED_COST_USD);
}
