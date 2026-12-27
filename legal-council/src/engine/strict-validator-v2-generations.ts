import type {
  StrictV2Event,
  StrictV2Compatibility,
  StrictV2History,
  StrictV2JournalEntry,
  StrictV2ReplayState,
  StrictV2Snapshot,
} from '../types/strict-v2-history.js';
import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';
import { replayHasUnsettledCalls, replayStrictV2Event } from './strict-validator-v2-replay.js';
import { initialStrictV2Replay, validateStrictV2ActiveHistory } from './strict-validator-v2.js';
import {
  createGenerationPricingReplay,
  type StrictV2GenerationPricingReplayContext,
} from './strict-validator-v2-generation-pricing.js';
export type { StrictV2GenerationPricingReplayContext } from './strict-validator-v2-generation-pricing.js';

type ResumeEvent = {
  type: 'resume';
  requestId: string;
  previewToken: string;
  approvedCapUsd: number;
  ownerPid: number;
  processIdentity: string;
};
type ResumeAdmittedEvent = {
  type: 'resume_admitted';
  requestId: string;
  previewToken: string;
  approvedCapUsd: number;
};
type ResumeBoundEvent = {
  type: 'resume_bound';
  ownerPid: number;
  processIdentity: string;
};
type ResumeAbandonedEvent = { type: 'resume_abandoned' };
type GenerationEntry = Omit<StrictV2JournalEntry, 'event'> & {
  event:
    StrictV2Event | ResumeEvent | ResumeAdmittedEvent | ResumeBoundEvent | ResumeAbandonedEvent;
};
function insist(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid generation history');
}

function same(left: unknown, right: unknown): boolean {
  return strictV2Encode(left).json === strictV2Encode(right).json;
}

function admit(
  state: StrictV2ReplayState,
  event: ResumeEvent | ResumeAdmittedEvent,
  generation: number,
): void {
  const attempt = state.attempts.at(-1);
  const children = [...state.children.values()];
  const spend = state.costs.reduce((total, cost) => total + cost.costUsd, 0);
  insist(
    same(
      Object.keys(event).sort(),
      event.type === 'resume'
        ? ['approvedCapUsd', 'ownerPid', 'previewToken', 'processIdentity', 'requestId', 'type']
        : ['approvedCapUsd', 'previewToken', 'requestId', 'type'],
    ) &&
      attempt &&
      ((state.status === 'errored' &&
        (attempt.state === 'drained' ||
          attempt.state === 'orphaned' ||
          attempt.state === 'abandoned')) ||
        (state.status === 'running' &&
          (attempt.state === 'drained' || attempt.state === 'abandoned'))) &&
      Number.isSafeInteger(generation) &&
      generation === attempt.generation + 1 &&
      typeof event.requestId === 'string' &&
      event.requestId.length > 0 &&
      typeof event.previewToken === 'string' &&
      event.previewToken.length > 0 &&
      event.approvedCapUsd === state.snapshot.run.root.cost_cap_usd &&
      Number.isFinite(spend) &&
      spend < event.approvedCapUsd &&
      (event.type === 'resume_admitted' ||
        (Number.isSafeInteger(event.ownerPid) &&
          event.ownerPid > 0 &&
          typeof event.processIdentity === 'string' &&
          event.processIdentity.length > 0)) &&
      !replayHasUnsettledCalls(state.calls) &&
      !state.capRefused &&
      children.every((child) => child.terminal || child.openTurn === null) &&
      children.some((child) => !child.terminal),
  );
  state.attempts.push({
    rootId: state.snapshot.run.root.id,
    generation,
    ownerPid: event.type === 'resume' ? event.ownerPid : null,
    processIdentity: event.type === 'resume' ? event.processIdentity : null,
    state: event.type === 'resume' ? 'active' : 'unbound',
  });
  state.status = 'running';
}

function bind(state: StrictV2ReplayState, event: ResumeBoundEvent, generation: number): void {
  const attempt = state.attempts.at(-1);
  insist(
    same(Object.keys(event).sort(), ['ownerPid', 'processIdentity', 'type']) &&
      state.status === 'running' &&
      attempt?.state === 'unbound' &&
      attempt.generation === generation &&
      attempt.ownerPid === null &&
      attempt.processIdentity === null &&
      Number.isSafeInteger(event.ownerPid) &&
      event.ownerPid > 0 &&
      typeof event.processIdentity === 'string' &&
      event.processIdentity.length > 0,
  );
  attempt.ownerPid = event.ownerPid;
  attempt.processIdentity = event.processIdentity;
  attempt.state = 'active';
}

function abandon(
  state: StrictV2ReplayState,
  event: ResumeAbandonedEvent,
  generation: number,
): void {
  const attempt = state.attempts.at(-1);
  insist(
    same(Object.keys(event), ['type']) &&
      state.status === 'running' &&
      attempt?.state === 'unbound' &&
      attempt.generation === generation &&
      attempt.ownerPid === null &&
      attempt.processIdentity === null,
  );
  attempt.state = 'abandoned';
}

function verifyEntry(
  history: StrictV2History,
  state: StrictV2ReplayState,
  entry: GenerationEntry,
  index: number,
  previous: string | null,
  ids: Set<string>,
): void {
  insist(
    entry &&
      same(Object.keys(entry).sort(), [
        'event',
        'generation',
        'operationId',
        'previousSha256',
        'revision',
        'rootId',
        'version',
      ]) &&
      entry.version === 2 &&
      entry.rootId === state.snapshot.run.root.id &&
      entry.revision === index + 1 &&
      typeof entry.operationId === 'string' &&
      entry.operationId.length > 0 &&
      !ids.has(entry.operationId) &&
      entry.previousSha256 === previous &&
      (index !== 0 ||
        (entry.event.type === 'launch' && entry.event.snapshotSha256 === history.snapshot.sha256)),
  );
  const receipts = history.operationReceipts.filter(
    (receipt) => receipt.operationId === entry.operationId,
  );
  insist(
    receipts.length === 1 &&
      same(Object.keys(receipts[0]).sort(), ['journalSha256', 'operationId']) &&
      receipts[0].journalSha256 === history.journal[index].sha256,
  );
}

/**
 * Replay a proposed canonical generation stream from its supplied snapshot.
 * Resume events are hypothetical semantic inputs, not persisted acceptance evidence.
 * This does not validate snapshot compatibility or final projections and never authorizes admission.
 */
export function replayStrictV2Generations(
  history: StrictV2History,
  pricing?: StrictV2GenerationPricingReplayContext,
): StrictV2ReplayState {
  const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
  const state = initialStrictV2Replay(snapshot);
  const ids = new Set<string>();
  const requests = new Set<string>();
  const pricingReplay = createGenerationPricingReplay(state, pricing);
  let previous: string | null = null;
  insist(history.journal.length > 0);
  for (const [index, bytes] of history.journal.entries()) {
    const entry = strictV2Decode(bytes) as GenerationEntry;
    verifyEntry(history, state, entry, index, previous, ids);
    if (entry.event.type === 'resume' || entry.event.type === 'resume_admitted') {
      insist(!requests.has(entry.event.requestId));
      admit(state, entry.event, entry.generation);
      requests.add(entry.event.requestId);
    } else if (entry.event.type === 'resume_bound') {
      bind(state, entry.event, entry.generation);
    } else if (entry.event.type === 'resume_abandoned') {
      abandon(state, entry.event, entry.generation);
    } else {
      const eventPricing = pricingReplay.forEvent(
        entry.event,
        entry.generation,
        entry.operationId,
        bytes.sha256,
      );
      replayStrictV2Event(state, entry.event, entry.generation, eventPricing);
    }
    ids.add(entry.operationId);
    previous = bytes.sha256;
  }
  insist(history.operationReceipts.length === ids.size);
  pricingReplay.finish();
  return state;
}

/**
 * Validate the initial snapshot through the existing strict validator, then verify every
 * replay projection. The binding must be resolved independently by the caller.
 * Persisted accepted decisions do not establish admission authority.
 */
function validateInitial(
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
): StrictV2Snapshot {
  const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
  const initial = initialStrictV2Replay(snapshot);
  const launch = history.journal[0];
  insist(launch);
  const entry = strictV2Decode(launch) as StrictV2JournalEntry;
  insist(entry.event.type === 'launch');
  const probe: StrictV2History = {
    snapshot: history.snapshot,
    journal: [launch],
    operationReceipts: history.operationReceipts.filter(
      (receipt) => receipt.operationId === entry.operationId,
    ),
    root: {
      id: snapshot.run.root.id,
      status: 'running',
      revision: 1,
      capUsd: snapshot.run.root.cost_cap_usd,
      spendUsd: 0,
    },
    children: [...initial.children.values()].map((checkpoint) => ({
      childId: checkpoint.childId,
      parentId: snapshot.run.root.id,
      terminal: false,
      checkpoint: strictV2Encode(checkpoint),
    })),
    attempts: [
      {
        rootId: snapshot.run.root.id,
        generation: 1,
        ownerPid: entry.event.ownerPid,
        processIdentity: entry.event.processIdentity,
        state: 'active',
      },
    ],
    calls: [],
    costs: [],
    transcripts: [],
    outcomes: [],
  };
  insist(validateStrictV2ActiveHistory(probe, compatibility).ok);
  return snapshot;
}

export function verifyStrictV2GenerationHistory(
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
  pricing?: StrictV2GenerationPricingReplayContext,
): StrictV2ReplayState {
  const snapshot = validateInitial(history, compatibility);
  const state = replayStrictV2Generations(history, pricing);
  const sorted = (values: unknown[]) => values.map((value) => strictV2Encode(value).json).sort();
  insist(
    history.children.length === state.children.size &&
      new Set(history.children.map((child) => child.childId)).size === state.children.size &&
      history.children.every((child) => {
        const checkpoint = state.children.get(child.childId);
        return (
          same(Object.keys(child).sort(), ['checkpoint', 'childId', 'parentId', 'terminal']) &&
          checkpoint &&
          child.parentId === snapshot.run.root.id &&
          child.terminal === (checkpoint.terminal !== null) &&
          same(strictV2Decode(child.checkpoint), checkpoint)
        );
      }) &&
      same(sorted(history.attempts), sorted(state.attempts)) &&
      same(sorted(history.calls), sorted(state.calls)) &&
      same(sorted(history.costs), sorted(state.costs)) &&
      same(sorted(history.transcripts), sorted(state.transcripts)) &&
      same(sorted(history.outcomes), sorted(state.outcomes)),
  );
  const spend = state.costs.reduce((sum, cost) => sum + cost.costUsd, 0);
  insist(
    Number.isFinite(spend) &&
      same(Object.keys(history.root).sort(), ['capUsd', 'id', 'revision', 'spendUsd', 'status']) &&
      history.root.id === snapshot.run.root.id &&
      history.root.status === state.status &&
      history.root.revision === history.journal.length &&
      history.root.capUsd === snapshot.run.root.cost_cap_usd &&
      history.root.spendUsd === spend,
  );
  return state;
}

/** Generation-aware replay policy for experimental preview and worker validation. */
export function validateStrictV2GenerationPolicy(
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
  context?: { mode: 'preview' | 'active' | 'in-flight' },
  pricing?: StrictV2GenerationPricingReplayContext,
): { ok: boolean; spendUsd?: number } {
  try {
    const state = verifyStrictV2GenerationHistory(history, compatibility, pricing);
    const attempt = state.attempts.at(-1);
    const unsettled = state.calls.filter((call) => call.state !== 'committed');
    if (context?.mode === 'preview') {
      const children = [...state.children.values()];
      insist(
        attempt &&
          ((state.status === 'errored' &&
            (attempt.state === 'drained' ||
              attempt.state === 'orphaned' ||
              attempt.state === 'abandoned')) ||
            (state.status === 'running' &&
              (attempt.state === 'drained' ||
                attempt.state === 'orphaned' ||
                attempt.state === 'abandoned'))) &&
          unsettled.length === 0 &&
          children.some((child) => !child.terminal) &&
          children.every((child) => child.terminal || child.openTurn === null) &&
          history.root.spendUsd < history.root.capUsd,
      );
    } else if (context?.mode === 'active') {
      insist(state.status === 'running' && attempt?.state === 'active' && !unsettled.length);
    } else if (context?.mode === 'in-flight') {
      const last = strictV2Decode(history.journal.at(-1)!) as GenerationEntry;
      insist(
        state.status === 'running' &&
          attempt?.state === 'active' &&
          unsettled.length === 1 &&
          unsettled[0].state === 'dispatched' &&
          unsettled[0].generation === attempt.generation &&
          last.event.type === 'dispatch' &&
          last.generation === attempt.generation &&
          last.event.callId === unsettled[0].callId,
      );
    } else {
      insist(!context);
    }
    return { ok: true, spendUsd: history.root.spendUsd };
  } catch {
    return { ok: false };
  }
}

/**
 * Verify a terminal generation stream without authorizing settlement or admission.
 * The final owner must have drained, and every call and child must be settled.
 */
export function verifyStrictV2TerminalGenerationHistory(
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
  pricing?: StrictV2GenerationPricingReplayContext,
): StrictV2ReplayState {
  const state = verifyStrictV2GenerationHistory(history, compatibility, pricing);
  insist(
    state.status === 'running' &&
      state.attempts.at(-1)?.state === 'drained' &&
      !replayHasUnsettledCalls(state.calls) &&
      [...state.children.values()].every(
        (child) =>
          child.terminal !== null &&
          !child.openTurn?.actors.some(
            (actor) =>
              actor.progress.state === 'dispatched' || actor.progress.state === 'uncertain',
          ),
      ),
  );
  return state;
}
