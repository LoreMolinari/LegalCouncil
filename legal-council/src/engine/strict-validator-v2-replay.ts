import type { ChildCheckpoint } from '../types/run-store.js';
import type { StrictV2Event, StrictV2ReplayState } from '../types/strict-v2-history.js';
import { advanceTurn, completeTurn, turnKey } from './state-machine.js';
import { openStrictTurn } from './strict-worker-turn.js';
import { save, toMachine } from './strict-worker-state.js';
import { replayStrictTerminal } from './strict-worker-sentenza.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import {
  strictV2DispatchAmount,
  validStrictV2DispatchBound,
  validStrictV2ProxyDispatchEstimate,
} from '../types/strict-v2-dispatch.js';
import { strictV2ReplayCostValid } from './strict-validator-v2-replay-cost.js';
import type { GenerationPricingCostContext } from '../types/generation-pricing-cost.js';
import type { StrictV2DispatchBound } from '../types/strict-v2-dispatch.js';
import { validGenerationPricingDispatch } from './generation-pricing-dispatch.js';
import { verifyStrictV2EventShape } from './strict-validator-v2-replay-events.js';

export interface StrictV2EventPricingContext {
  context: GenerationPricingCostContext;
  date: string;
  bound?: StrictV2DispatchBound;
}

function insist(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid transition');
}
function equal(a: unknown, b: unknown): boolean {
  return strictV2Encode(a).json === strictV2Encode(b).json;
}
function exact(value: object, keys: string[]): boolean {
  return equal(Object.keys(value).sort(), keys.sort());
}
function child(state: StrictV2ReplayState, id: string, revision: number): ChildCheckpoint {
  const cp = state.children.get(id);
  insist(cp && cp.revision === revision && !cp.terminal && Number.isSafeInteger(revision));
  return cp;
}
function commit(cp: ChildCheckpoint, digest: string): void {
  cp.revision++;
  insist(strictV2Encode(cp).sha256 === digest);
}
function spent(state: StrictV2ReplayState): number {
  return state.costs.reduce((sum, cost) => sum + cost.costUsd, 0);
}
function belowCap(state: StrictV2ReplayState): boolean {
  const total = spent(state);
  return Number.isFinite(total) && total < state.snapshot.run.root.cost_cap_usd;
}
function capRefusal(
  state: StrictV2ReplayState,
  event: Extract<StrictV2Event, { type: 'cap_refusal' }>,
  pricing?: StrictV2EventPricingContext,
): void {
  const cp = child(state, event.childId, event.preRevision);
  const turn = cp.openTurn;
  const total = spent(state);
  const cap = state.snapshot.run.root.cost_cap_usd;
  const bound = event.bound;
  insist(
    !state.capRefused &&
      turn &&
      Number.isSafeInteger(event.actorIndex) &&
      event.actorIndex >= 0 &&
      turn.actors[event.actorIndex]?.progress.state === 'pending' &&
      turn.actors
        .slice(0, event.actorIndex)
        .every((actor) => actor.progress.state === 'succeeded' && actor.progress.costComplete) &&
      !state.calls.some((call) => call.state !== 'committed') &&
      validStrictV2DispatchBound(bound) &&
      (!pricing ||
        validGenerationPricingDispatch(
          { ...pricing.context, date: pricing.date, capUsd: cap, spendUsd: total },
          event,
        )) &&
      validStrictV2ProxyDispatchEstimate(bound) ===
        (state.snapshot.run.provider.provider === 'litellm') &&
      Number.isFinite(total) &&
      (total >= cap ||
        strictV2DispatchAmount(bound) > cap - total ||
        total + strictV2DispatchAmount(bound) > cap),
  );
  state.capRefused = true;
  commit(cp, event.checkpointSha256);
}
function open(state: StrictV2ReplayState, event: Extract<StrictV2Event, { type: 'open' }>): void {
  const cp = child(state, event.childId, event.preRevision);
  insist(!state.capRefused && !cp.openTurn && cp.machine.turnsTaken < 5000 && belowCap(state));
  const machine = toMachine(state.snapshot.run, cp);
  const next = advanceTurn(machine);
  insist(next);
  const ordinal = cp.machine.turnsTaken + 1;
  cp.openTurn = openStrictTurn(next, () => ordinal);
  cp.machine = save(machine, ordinal);
  commit(cp, event.checkpointSha256);
}
function dispatch(
  state: StrictV2ReplayState,
  event: Extract<StrictV2Event, { type: 'dispatch' }>,
  generation: number,
  pricing?: StrictV2EventPricingContext,
): void {
  const cp = child(state, event.childId, event.preRevision);
  const turn = cp.openTurn;
  insist(
    !state.capRefused &&
      turn &&
      belowCap(state) &&
      Number.isSafeInteger(event.actorIndex) &&
      event.actorIndex >= 0 &&
      event.callId &&
      (!pricing ||
        validGenerationPricingDispatch(
          {
            ...pricing.context,
            date: pricing.date,
            capUsd: state.snapshot.run.root.cost_cap_usd,
            spendUsd: spent(state),
          },
          event,
        )) &&
      (event.bound === undefined ||
        (validStrictV2DispatchBound(event.bound) &&
          validStrictV2ProxyDispatchEstimate(event.bound) ===
            (state.snapshot.run.provider.provider === 'litellm') &&
          strictV2DispatchAmount(event.bound) <=
            state.snapshot.run.root.cost_cap_usd - spent(state) &&
          spent(state) + strictV2DispatchAmount(event.bound) <=
            state.snapshot.run.root.cost_cap_usd)) &&
      !state.calls.some((call) => call.state !== 'committed') &&
      !state.calls.some((c) => c.callId === event.callId),
  );
  const actor = turn.actors[event.actorIndex];
  insist(
    actor?.progress.state === 'pending' &&
      turn.actors
        .slice(0, event.actorIndex)
        .every((a) => a.progress.state === 'succeeded' && a.progress.costComplete),
  );
  actor.progress = { state: 'dispatched', callId: event.callId };
  state.calls.push({
    rootId: state.snapshot.run.root.id,
    generation,
    childId: cp.childId,
    turnOrdinal: turn.ordinal,
    actorIndex: event.actorIndex,
    callId: event.callId,
    state: 'dispatched',
  });
  commit(cp, event.checkpointSha256);
}
function success(
  state: StrictV2ReplayState,
  event: Extract<StrictV2Event, { type: 'success' }>,
  generation: number,
  pricing?: StrictV2EventPricingContext,
): void {
  const cp = child(state, event.childId, event.preRevision),
    turn = cp.openTurn;
  insist(turn && Number.isSafeInteger(event.actorIndex) && event.actorIndex >= 0);
  const actor = turn.actors[event.actorIndex];
  const call = state.calls.find((c) => c.callId === event.callId);
  insist(
    actor?.progress.state === 'dispatched' &&
      actor.progress.callId === event.callId &&
      call &&
      call.state === 'dispatched' &&
      call.generation === generation &&
      call.childId === cp.childId &&
      call.actorIndex === event.actorIndex &&
      call.turnOrdinal === turn.ordinal,
  );
  const result = event.result;
  insist(
    result &&
      exact(result, ['content', 'actType', 'isAiGenerated']) &&
      typeof result.content === 'string' &&
      ['oral', 'written', 'ruling'].includes(result.actType) &&
      typeof result.isAiGenerated === 'boolean' &&
      (!pricing || pricing.bound) &&
      strictV2ReplayCostValid(
        state,
        event,
        pricing?.bound
          ? { context: pricing.context, bound: pricing.bound, date: pricing.date }
          : undefined,
      ),
  );
  const sequence = state.transcripts.filter((t) => t.run_id === cp.childId).length + 1;
  const expected = {
    id: `strict:${event.callId}`,
    run_id: cp.childId,
    sequence_number: sequence,
    actor: actor.actorId,
    act_type: result.actType,
    content: result.content,
    is_ai_generated: result.isAiGenerated,
    phase_id: turn.phaseId,
    turn_act: turn.turn.act,
    timestamp: event.cost.timestamp,
  };
  insist(equal(event.transcript, turn.visible ? expected : null));
  actor.progress = { state: 'succeeded', callId: event.callId, result, costComplete: true };
  call.state = 'committed';
  state.costs.push(event.cost);
  if (event.transcript) state.transcripts.push(event.transcript);
  commit(cp, event.checkpointSha256);
}
function failure(
  state: StrictV2ReplayState,
  event: Extract<StrictV2Event, { type: 'failure' }>,
  generation: number,
): void {
  const cp = child(state, event.childId, event.preRevision);
  const turn = cp.openTurn;
  insist(turn && Number.isSafeInteger(event.actorIndex) && event.actorIndex >= 0);
  const actor = turn.actors[event.actorIndex];
  const call = state.calls.find((item) => item.callId === event.callId);
  insist(
    actor?.progress.state === 'dispatched' &&
      actor.progress.callId === event.callId &&
      call?.state === 'dispatched' &&
      call.generation === generation &&
      call.childId === cp.childId &&
      call.actorIndex === event.actorIndex &&
      call.turnOrdinal === turn.ordinal &&
      typeof event.error === 'string',
  );
  const cost = event.cost;
  if (cost !== null) {
    insist(cost && typeof cost === 'object' && !Array.isArray(cost));
    const fields = ['id', 'runId', 'timestamp', 'provider', 'model', 'costUsd'];
    if (Object.hasOwn(cost, 'inputTokens')) fields.push('inputTokens');
    if (Object.hasOwn(cost, 'outputTokens')) fields.push('outputTokens');
    insist(
      exact(cost, fields) &&
        cost.id === event.callId &&
        cost.runId === event.childId &&
        typeof cost.timestamp === 'string' &&
        !!cost.timestamp &&
        typeof cost.provider === 'string' &&
        !!cost.provider &&
        typeof cost.model === 'string' &&
        !!cost.model &&
        Number.isFinite(cost.costUsd) &&
        cost.costUsd >= 0 &&
        ['inputTokens', 'outputTokens'].every((key) => {
          const value = cost[key as 'inputTokens' | 'outputTokens'];
          return !Object.hasOwn(cost, key) || (Number.isSafeInteger(value) && Number(value) >= 0);
        }),
    );
    state.costs.push(cost);
  }
  actor.progress = { state: 'uncertain', callId: event.callId, error: event.error };
  call.state = 'uncertain';
  commit(cp, event.checkpointSha256);
}
function incorporate(cp: ChildCheckpoint, machine: ReturnType<typeof toMachine>): void {
  const turn = cp.openTurn;
  if (!turn?.visible) return;
  const contents = turn.actors.flatMap((a) =>
    a.progress.state === 'succeeded' ? [a.progress.result.content] : [],
  );
  if (contents.length)
    completeTurn(
      machine,
      turn.phaseId,
      turnKey(turn.turn.act, turn.roundIndex ?? undefined),
      contents.join('\n\n'),
    );
}
function retire(
  state: StrictV2ReplayState,
  event: Extract<StrictV2Event, { type: 'retire' }>,
): void {
  const cp = child(state, event.childId, event.preRevision);
  insist(
    cp.openTurn &&
      cp.openTurn.actors.every((a) => a.progress.state === 'succeeded' && a.progress.costComplete),
  );
  const machine = toMachine(state.snapshot.run, cp);
  incorporate(cp, machine);
  cp.machine = save(machine, cp.machine.turnsTaken);
  cp.openTurn = null;
  commit(cp, event.checkpointSha256);
}
function finish(
  state: StrictV2ReplayState,
  event: Extract<StrictV2Event, { type: 'finish' }>,
): void {
  const cp = child(state, event.childId, event.preRevision),
    machine = toMachine(state.snapshot.run, cp);
  insist(
    !cp.openTurn?.actors.some(
      (a) => a.progress.state === 'dispatched' || a.progress.state === 'uncertain',
    ),
  );
  if (event.status === 'completed') {
    insist(!cp.openTurn && advanceTurn(machine) === null);
  } else {
    insist(event.status === 'stopped' || event.status === 'stopped_at_cap');
    if (event.status === 'stopped_at_cap') {
      const total = spent(state);
      insist(
        Number.isFinite(total) &&
          (total >= state.snapshot.run.root.cost_cap_usd || state.capRefused),
      );
    }
    machine.status = event.status;
    incorporate(cp, machine);
  }
  cp.machine = save(machine, cp.machine.turnsTaken);
  cp.terminal = replayStrictTerminal(cp, machine, event.status, event.checkpointSha256);
  state.outcomes.push(cp.terminal.sentenza);
  commit(cp, event.checkpointSha256);
}
function replayChild(
  state: StrictV2ReplayState,
  event: Exclude<StrictV2Event, { type: 'launch' | 'drain' | 'error' }>,
  generation: number,
  pricing?: StrictV2EventPricingContext,
): void {
  switch (event.type) {
    case 'open':
      open(state, event);
      break;
    case 'dispatch':
      dispatch(state, event, generation, pricing);
      break;
    case 'cap_refusal':
      capRefusal(state, event, pricing);
      break;
    case 'success':
      success(state, event, generation, pricing);
      break;
    case 'failure':
      failure(state, event, generation);
      break;
    case 'retire':
      retire(state, event);
      break;
    case 'finish':
      finish(state, event);
      break;
  }
}
export function replayStrictV2Event(
  state: StrictV2ReplayState,
  event: StrictV2Event,
  generation: number,
  pricing?: StrictV2EventPricingContext,
): void {
  verifyStrictV2EventShape(state, event, generation, pricing);
  const attempt = state.attempts.at(-1);
  if (event.type === 'launch') {
    insist(
      !attempt &&
        generation === 1 &&
        Number.isSafeInteger(event.ownerPid) &&
        event.ownerPid > 0 &&
        typeof event.processIdentity === 'string' &&
        !!event.processIdentity,
    );
    state.attempts.push({
      rootId: state.snapshot.run.root.id,
      generation,
      ownerPid: event.ownerPid,
      processIdentity: event.processIdentity,
      state: 'active',
    });
  } else if (event.type === 'drain') {
    insist(
      attempt?.state === 'active' &&
        generation === attempt.generation &&
        state.status === 'running' &&
        event.ownerPid === attempt.ownerPid &&
        event.processIdentity === attempt.processIdentity &&
        (event.state === 'drained' || event.state === 'orphaned'),
    );
    attempt.state = event.state;
  } else if (event.type === 'error') {
    insist(
      attempt &&
        generation === attempt.generation &&
        ['drained', 'orphaned', 'abandoned'].includes(attempt.state) &&
        state.status === 'running',
    );
    state.status = 'errored';
  } else {
    insist(
      attempt?.state === 'active' &&
        state.status === 'running' &&
        generation === attempt.generation,
    );
    replayChild(state, event, generation, pricing);
  }
}
export { replayHasUnsettledCalls } from './strict-validator-v2-replay-cost.js';
