import type { AdvanceTurnResult } from './state-machine.js';

/** Normalize a turn's actors and reject an empty actor list before resolving it. */
export function actorsForTurn(
  turn: AdvanceTurnResult['turn'],
  phase: AdvanceTurnResult['phase'],
): string[] {
  const actorIds = Array.isArray(turn.actor) ? turn.actor : [turn.actor];
  if (actorIds.length === 0)
    throw new Error(`Turn "${turn.act}" in phase "${phase.id}" has no actors`);
  return actorIds;
}
