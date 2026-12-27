/**
 * Seat projection: who sits where in a parent run, derived at read time from the run's
 * procedure roles and the actors observed in its stored transcript. Pure: no database,
 * services or engine HTTP client.
 */

import type { RoleDef, RoleKind } from '../types/engine.js';

export interface Seat {
  /** The stored actor string. */
  id: string;
  /** The procedure role kind, or 'unknown' for an actor the procedure does not define. */
  kind: RoleKind | 'unknown';
  optional: boolean;
  /** Sub-runs with at least one recorded entry from this actor. */
  sub_run_ids: string[];
}

/** Observed participation: actor -> ids of the sub-runs where it has at least one entry. */
export type SeatParticipation = ReadonlyMap<string, ReadonlySet<string>>;

// Sub-run ids share the parent's prefix, so length first sorts '<run>-2' before '<run>-10'.
const bySubRunOrder = (a: string, b: string): number =>
  a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

const byRawId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function subRunIds(participation: SeatParticipation, actor: string): string[] {
  return [...(participation.get(actor) ?? [])].sort(bySubRunOrder);
}

/**
 * Ordered seats. Known seats follow the procedure's role order: every non-optional role, and
 * optional roles observed in at least one sub-run. Unknown actors follow in raw-id order.
 * Without a procedure (`undefined`), every observed actor is an unknown seat.
 */
export function projectSeats(
  roles: readonly Pick<RoleDef, 'id' | 'kind' | 'optional'>[] | undefined,
  participation: SeatParticipation,
): Seat[] {
  const seats: Seat[] = [];
  const known = new Set<string>();
  for (const role of roles ?? []) {
    if (known.has(role.id)) continue;
    known.add(role.id);
    const optional = role.optional === true;
    const subRuns = subRunIds(participation, role.id);
    if (optional && subRuns.length === 0) continue;
    seats.push({ id: role.id, kind: role.kind, optional, sub_run_ids: subRuns });
  }
  const unknown = [...participation.keys()].filter((actor) => !known.has(actor)).sort(byRawId);
  for (const actor of unknown) {
    seats.push({
      id: actor,
      kind: 'unknown',
      optional: false,
      sub_run_ids: subRunIds(participation, actor),
    });
  }
  return seats;
}
