/**
 * Role → tier mapping — the single source of truth for assigning agent tiers.
 *
 * Both the agent selection path (turn-resolution) and the cost estimator
 * call this function. Adding a role that maps to a tier is one entry.
 *
 * Tiers:
 *   1 = Judge agent (required for sentenza quality)
 *   2 = Counsel / prosecutor / party agent
 *   3 = Not recommended for legal Italian (fallback, never selected by this function)
 */

export function getTierForRole(role: string): number {
  // Judge always gets tier 1.
  if (role.includes('giudice') || role.includes('judge')) return 1;
  // Default tier 2 for all other roles (counsel, parties, prosecutors).
  return 2;
}
