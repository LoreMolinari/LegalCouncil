import type { ChildCheckpoint, ChildStatus, OpenTurn, RunStore } from '../types/run-store.js';
import {
  completeTurn,
  priorTurnsFor,
  turnKey,
  type AdvanceTurnResult,
  type MachineState,
} from './state-machine.js';
import { check, save } from './strict-worker-state.js';
import { strictSentenza } from './strict-worker-sentenza.js';

export function openStrictTurn(next: AdvanceTurnResult, ordinal: () => number): OpenTurn {
  const ids = typeof next.turn.actor === 'string' ? [next.turn.actor] : next.turn.actor;
  check(
    ids.length > 0 && ids.every((id) => typeof id === 'string' && id.length > 0),
    'Invalid actors',
  );
  return {
    ordinal: ordinal(),
    phaseId: next.phase.id,
    turn: {
      actor: next.turn.actor,
      act: next.turn.act,
      ...(next.turn.schema === undefined ? {} : { schema: next.turn.schema }),
      ...(next.turn.note === undefined ? {} : { note: next.turn.note }),
      ...(next.turn.guarantee === undefined ? {} : { guarantee: next.turn.guarantee }),
    },
    roundIndex: next.roundIndex ?? null,
    visible: next.phase.visible_in_transcript !== false,
    actors: ids.map((actorId) => ({ actorId, progress: { state: 'pending' } })),
  };
}

export function priorActsForStrictTurn(
  store: Pick<RunStore, 'readTranscript'>,
  state: MachineState,
  childId: string,
  turn: OpenTurn,
): Record<string, string> {
  const current = priorTurnsFor(
    state.turnResults[turn.phaseId] ?? {},
    turn.turn.act,
    turn.roundIndex ?? undefined,
  );
  if (state.procedure.id !== 'civil_ordinary' || turn.phaseId !== 'decisione') return current;
  const briefs = store
    .readTranscript(childId)
    .filter((entry) => entry.phase_id === 'comparse_conclusionali');
  return {
    ...current,
    ...Object.fromEntries(
      briefs.map((entry) => [`${entry.phase_id}/${entry.turn_act}/${entry.actor}`, entry.content]),
    ),
  };
}

export function prepareStrictFinish(
  state: MachineState,
  checkpoint: ChildCheckpoint,
  status: ChildStatus,
) {
  state.status = status;
  const turn = checkpoint.openTurn;
  if (turn?.visible) {
    const contents = turn.actors.flatMap(({ progress }) =>
      progress.state === 'succeeded' ? [progress.result.content] : [],
    );
    if (contents.length)
      completeTurn(
        state,
        turn.phaseId,
        turnKey(turn.turn.act, turn.roundIndex ?? undefined),
        contents.join('\n\n'),
      );
  }
  return {
    machine: save(state, checkpoint.machine.turnsTaken),
    terminal: { status, sentenza: strictSentenza(state, checkpoint.childId) },
  };
}
