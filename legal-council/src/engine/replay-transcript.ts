// Reconstruct the exact visible prefix by walking the same machine used for execution.
// Transcripts do not contain round numbers or invisible checkpoints: never guess at an
// invisible frontier. A later visible entry is the only evidence it was crossed.
import type { TranscriptEntry } from '../types/engine.js';
import {
  advanceTurn,
  completeTurn,
  isReady,
  turnKey,
  type AdvanceTurnResult,
  type MachineState,
} from './state-machine.js';

const MAX_REPLAY_TURNS = 5000;

export interface ReplayCheckpoint {
  next: AdvanceTurnResult | null;
  contents: string[];
  invisibleActors: number;
}

function validateEntries(runId: string, entries: TranscriptEntry[]): void {
  const ids = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (
      entry.run_id !== runId ||
      entry.sequence_number !== index + 1 ||
      typeof entry.id !== 'string' ||
      !entry.id ||
      ids.has(entry.id) ||
      typeof entry.content !== 'string' ||
      typeof entry.is_ai_generated !== 'boolean' ||
      typeof entry.timestamp !== 'string' ||
      !Number.isFinite(Date.parse(entry.timestamp))
    )
      throw new Error('Unsafe resume: malformed transcript');
    ids.add(entry.id);
  }
}

export function replayTranscript(
  state: MachineState,
  runId: string,
  entries: TranscriptEntry[],
): ReplayCheckpoint {
  validateEntries(runId, entries);
  let index = 0;
  let invisibleActors = 0;
  let turns = 0;
  while (isReady(state)) {
    if (++turns > MAX_REPLAY_TURNS) throw new Error('Unsafe resume: replay exceeded turn limit');
    const next = advanceTurn(state);
    if (!next) continue;
    const actors = Array.isArray(next.turn.actor) ? next.turn.actor : [next.turn.actor];
    if (
      !actors.length ||
      actors.some((actor) => !state.procedure.roles.some((role) => role.id === actor))
    ) {
      throw new Error('Unsafe resume: invalid turn actors');
    }
    if (next.phase.visible_in_transcript === false) {
      if (index === entries.length)
        throw new Error('Unsafe resume: invisible phase checkpoint cannot be inferred');
      invisibleActors += actors.length;
      continue;
    }
    const contents: string[] = [];
    for (const actor of actors) {
      if (index === entries.length) return { next, contents, invisibleActors };
      const entry = entries[index];
      const actType =
        next.phase.medium === 'ruling'
          ? 'ruling'
          : state.profile.medium === 'both'
            ? 'written'
            : state.profile.medium;
      if (
        entry.phase_id !== next.phase.id ||
        entry.turn_act !== next.turn.act ||
        entry.actor !== actor ||
        entry.act_type !== actType
      ) {
        throw new Error(
          `Unsafe resume: transcript does not match expected turn at sequence ${index + 1}`,
        );
      }
      contents.push(entry.content);
      index++;
    }
    completeTurn(
      state,
      next.phase.id,
      turnKey(next.turn.act, next.roundIndex),
      contents.join('\n\n'),
    );
  }
  if (index !== entries.length)
    throw new Error('Unsafe resume: transcript extends beyond procedure');
  return { next: null, contents: [], invisibleActors };
}
