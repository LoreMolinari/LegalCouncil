import type Database from 'better-sqlite3';
import type { StrictV2ReplayContract } from '../types/strict-v2-replay-contract.js';
import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';
import type {
  StrictV2Compatibility,
  StrictV2History,
  StrictV2Snapshot,
} from '../types/strict-v2-history.js';
import { adaptVerifiedStrictV2History } from './strict-v2-adapter-validated.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-adapter-generations.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing-adapter.js';
import { decodeCanonicalBlob } from './strict-v2-canonical.js';
import { collectStrictV2RawHistory } from './strict-v2-history.js';
import {
  checkStrictV2GenerationPolicy,
  checkStrictV2WorkerPricingPolicy,
} from './strict-v2-generation-policy.js';
import { validStrictV2DispatchBound } from '../types/strict-v2-dispatch.js';

function validDispatchReceipt(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 0 ||
    (keys.length === 1 &&
      keys[0] === 'bound' &&
      validStrictV2DispatchBound((value as Record<string, unknown>).bound))
  );
}

function same(left: unknown, right: unknown): boolean {
  return strictV2Encode(left).json === strictV2Encode(right).json;
}

export function checkStrictV2DispatchEvidence(
  raw: ReturnType<typeof collectStrictV2RawHistory>,
): void {
  const fields = ['root_id', 'generation', 'child_id', 'turn_ordinal', 'actor_index'] as const;
  const dispatches = new Map<unknown, Record<string, unknown>>();
  for (const call of raw.calls) {
    if (call.phase !== 'dispatch') continue;
    if (dispatches.has(call.call_id)) throw new Error('Invalid strict v2 dispatch identity');
    dispatches.set(call.call_id, call);
  }
  for (const call of raw.calls) {
    if (call.phase === 'dispatch') {
      if (!validDispatchReceipt(decodeCanonicalBlob(call.receipt_bytes, call.receipt_sha256)))
        throw new Error('Invalid strict v2 dispatch receipt');
      continue;
    }
    const dispatch = dispatches.get(call.call_id);
    if (!dispatch || fields.some((field) => call[field] !== dispatch[field]))
      throw new Error('Invalid strict v2 dispatch identity');
  }
}

function checkProjection(
  history: StrictV2History,
  callId: string,
  replay: StrictV2ReplayContract,
): void {
  const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
  const state = replay.initial(snapshot);
  for (const bytes of history.journal) {
    const entry = strictV2Decode(bytes) as {
      event: Parameters<StrictV2ReplayContract['replay']>[1];
      generation: number;
    };
    replay.replay(state, entry.event, entry.generation);
  }
  const sort = <T>(items: T[], key: (item: T) => string): T[] =>
    [...items].sort((left, right) => key(left).localeCompare(key(right)));
  if (
    state.status !== 'running' ||
    state.attempts.length !== 1 ||
    state.attempts[0].state !== 'active' ||
    state.calls.filter((call) => call.state === 'dispatched').length !== 1 ||
    state.calls.find((call) => call.callId === callId)?.state !== 'dispatched' ||
    history.children.length !== state.children.size ||
    history.children.some((child) => {
      const checkpoint = state.children.get(child.childId);
      return (
        !checkpoint ||
        child.parentId !== snapshot.run.root.id ||
        child.terminal !== (checkpoint.terminal !== null) ||
        !same(strictV2Decode(child.checkpoint), checkpoint)
      );
    }) ||
    !same(
      sort(history.attempts, (attempt) => String(attempt.generation)),
      state.attempts,
    ) ||
    !same(
      sort(history.calls, (call) => call.callId),
      sort(state.calls, (call) => call.callId),
    ) ||
    !same(
      sort(history.costs, (cost) => cost.id),
      sort(state.costs, (cost) => cost.id),
    ) ||
    !same(
      sort(history.transcripts, (entry) => entry.id),
      sort(state.transcripts, (entry) => entry.id),
    ) ||
    !same(
      sort(history.outcomes, (outcome) => outcome.run_id),
      sort(state.outcomes, (outcome) => outcome.run_id),
    )
  )
    throw new Error('Invalid strict v2 in-flight projection');
}

function verifyGenerationInFlight(
  db: Database.Database,
  rootId: string,
  binding: StrictV2Compatibility,
  callId: string,
  replay: StrictV2ReplayContract,
  raw: ReturnType<typeof collectStrictV2RawHistory>,
): void {
  if (!replay.generationPricing && !replay.generations)
    throw new Error('Unsupported strict v2 generation history');
  const priced = replay.generationPricing
    ? adaptExperimentalPersistedGenerationPricing(db, rootId, binding, replay.generationPricing)
    : undefined;
  const { history, state } =
    priced ?? adaptVerifiedStrictV2GenerationHistory(db, rootId, binding, replay.generations!);
  if (priced && replay.generationPricing)
    checkStrictV2WorkerPricingPolicy(replay.generationPricing, history, binding, 'in-flight', {
      records: priced.records,
      markers: priced.markers,
    });
  else checkStrictV2GenerationPolicy(replay.validateGenerations, history, binding, 'in-flight');
  const last = history.journal.at(-1);
  const entry = last && (strictV2Decode(last) as { event: { type: string; callId?: string } });
  const dispatch = raw.calls.find((call) => call.call_id === callId && call.phase === 'dispatch');
  const receipt = dispatch && decodeCanonicalBlob(dispatch.receipt_bytes, dispatch.receipt_sha256);
  const active = state.attempts.at(-1);
  if (
    !entry ||
    entry.event.type !== 'dispatch' ||
    entry.event.callId !== callId ||
    !dispatch ||
    !validDispatchReceipt(receipt) ||
    state.status !== 'running' ||
    active?.state !== 'active' ||
    dispatch.generation !== active.generation ||
    state.calls.filter((call) => call.state === 'dispatched').length !== 1 ||
    state.calls.some((call) => call.state !== 'committed' && call.callId !== callId) ||
    state.calls.find((call) => call.callId === callId)?.state !== 'dispatched'
  )
    throw new Error('Invalid strict v2 in-flight generation projection');
}

function verifySingleGenerationInFlight(
  db: Database.Database,
  rootId: string,
  binding: StrictV2Compatibility,
  callId: string,
  replay: StrictV2ReplayContract,
  raw: ReturnType<typeof collectStrictV2RawHistory>,
): void {
  const history = adaptVerifiedStrictV2History(db, rootId);
  const last = history.journal.at(-1);
  const entry = last && (strictV2Decode(last) as { event: { type: string; callId?: string } });
  if (!entry || entry.event.type !== 'dispatch' || entry.event.callId !== callId)
    throw new Error('Strict v2 dispatch is not the latest event');
  const dispatch = raw.calls.find((call) => call.call_id === callId && call.phase === 'dispatch');
  const receipt = dispatch && decodeCanonicalBlob(dispatch.receipt_bytes, dispatch.receipt_sha256);
  if (
    !dispatch ||
    !validDispatchReceipt(receipt) ||
    history.calls.filter((call) => call.callId === callId).length !== 1
  )
    throw new Error('Invalid strict v2 dispatch receipt');
  const prefix: StrictV2History = {
    ...history,
    journal: history.journal.slice(0, -1),
    operationReceipts: history.operationReceipts.filter(
      (receipt) => receipt.journalSha256 !== last.sha256,
    ),
    root: { ...history.root, revision: history.root.revision - 1 },
    calls: history.calls.filter((call) => call.callId !== callId),
  };
  const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
  const state = replay.initial(snapshot);
  for (const bytes of prefix.journal) {
    const event = strictV2Decode(bytes) as {
      event: Parameters<StrictV2ReplayContract['replay']>[1];
      generation: number;
    };
    replay.replay(state, event.event, event.generation);
  }
  prefix.children = prefix.children.map((child) => {
    const checkpoint = state.children.get(child.childId);
    if (!checkpoint) throw new Error('Strict v2 child missing from replay');
    return {
      ...child,
      terminal: checkpoint.terminal !== null,
      checkpoint: strictV2Encode(checkpoint),
    };
  });
  if (!replay.validate(prefix, binding).ok) throw new Error('Invalid strict v2 dispatch prefix');
  checkProjection(history, callId, replay);
}

/** Verify the committed prefix and its sole dispatch without authorizing a provider retry. */
export function verifyStrictV2InFlight(
  db: Database.Database,
  rootId: string,
  binding: StrictV2Compatibility,
  callId: string,
  replay: StrictV2ReplayContract,
): void {
  if (!db.inTransaction) throw new Error('Strict v2 in-flight validation requires a transaction');
  const raw = collectStrictV2RawHistory(db, rootId);
  if (
    raw.roots.length !== 1 ||
    raw.roots[0].root_revision !== raw.journal.length ||
    raw.journal.some((row, index) => row.root_revision !== index + 1)
  )
    throw new Error('Invalid strict v2 journal revision');
  checkStrictV2DispatchEvidence(raw);
  if (replay.generationPricing || raw.attempts.length > 1)
    verifyGenerationInFlight(db, rootId, binding, callId, replay, raw);
  else verifySingleGenerationInFlight(db, rootId, binding, callId, replay, raw);
}
