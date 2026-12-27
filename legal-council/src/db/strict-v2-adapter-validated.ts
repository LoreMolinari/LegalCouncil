import type Database from 'better-sqlite3';
import type { ChildCheckpoint } from '../types/run-store.js';
import type { StrictV2ReplayContract } from '../types/strict-v2-replay-contract.js';
import type {
  StrictV2Bytes,
  StrictV2Compatibility,
  StrictV2History,
  StrictV2JournalEntry,
  StrictV2Snapshot,
} from '../types/strict-v2-history.js';
import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';
import { validStrictV2DispatchBound } from '../types/strict-v2-dispatch.js';
import { decodeRowBlob, insist, strictObject, strictSame } from './strict-v2-adapter-decode.js';
import { adaptStrictV2RawHistory } from './strict-v2-adapter.js';
import { checkStrictV2PersistedEvidence } from './strict-v2-adapter-evidence.js';
import { buildJournal } from './strict-v2-adapter-journal.js';
import { buildStrictV2Outcomes } from './strict-v2-outcome-projection.js';
import type { RawCallRow } from './strict-v2-adapter-rows.js';
import {
  collectStrictV2RawHistory,
  collectStrictV2RawHistoryWithPricing,
} from './strict-v2-history.js';

type RawHistory = ReturnType<typeof collectStrictV2RawHistory>;
type Row = Record<string, unknown>;

function collectVerifiedRawHistory(db: Database.Database, rootId: string): RawHistory {
  const { history, pricingEvidence } = collectStrictV2RawHistoryWithPricing(db, rootId);
  if (pricingEvidence.length !== 0) throw new Error('Unmarked generation pricing evidence');
  return history;
}

type StrictV2UncertainDiagnostic = {
  kind: 'uncertain';
  admissionAllowed: false;
  callId: string;
  childId: string;
  recordedCostUsd: number | null;
};

function diagnosticCall(raw: RawHistory): { dispatch: RawCallRow; failure: RawCallRow } {
  const dispatches = raw.calls.filter((call) => call.phase === 'dispatch');
  const failures = raw.calls.filter((call) => call.phase === 'failure');
  insist(raw.calls.length === 2 && dispatches.length === 1 && failures.length === 1);
  const dispatch = dispatches[0];
  const failure = failures[0];
  const keys = [
    'call_id',
    'root_id',
    'generation',
    'child_id',
    'turn_ordinal',
    'actor_index',
  ] as const;
  const dispatchReceipt = strictObject(decodeRowBlob(dispatch, 'receipt'));
  insist(
    keys.every((key) => dispatch[key] === failure[key]) &&
      typeof failure.call_id === 'string' &&
      failure.call_id.length > 0 &&
      typeof failure.child_id === 'string' &&
      failure.child_id.length > 0 &&
      Number.isSafeInteger(failure.turn_ordinal) &&
      Number.isSafeInteger(failure.actor_index) &&
      Number(failure.actor_index) >= 0 &&
      (strictSame(dispatchReceipt, {}) ||
        (strictSame(Object.keys(dispatchReceipt), ['bound']) &&
          validStrictV2DispatchBound(dispatchReceipt.bound))),
  );
  return { dispatch, failure };
}

function diagnosticCost(raw: RawHistory, failure: RawCallRow, receipt: Row): number | null {
  const costs = raw.costs;
  if (receipt.cost === null) {
    insist(costs.length === 0);
    return null;
  }
  const cost = strictObject(receipt.cost);
  const keys = ['costUsd', 'id', 'model', 'provider', 'runId', 'timestamp'];
  if (Object.hasOwn(cost, 'inputTokens')) keys.push('inputTokens');
  if (Object.hasOwn(cost, 'outputTokens')) keys.push('outputTokens');
  insist(
    strictSame(Object.keys(cost).sort(), keys.sort()) &&
      cost.id === failure.call_id &&
      cost.runId === failure.child_id &&
      typeof cost.provider === 'string' &&
      cost.provider.length > 0 &&
      typeof cost.model === 'string' &&
      cost.model.length > 0 &&
      typeof cost.timestamp === 'string' &&
      cost.timestamp.length > 0 &&
      typeof cost.costUsd === 'number' &&
      Number.isFinite(cost.costUsd) &&
      cost.costUsd >= 0 &&
      ['inputTokens', 'outputTokens'].every(
        (key) =>
          !Object.hasOwn(cost, key) || (Number.isSafeInteger(cost[key]) && Number(cost[key]) >= 0),
      ) &&
      costs.length === 1,
  );
  const row = costs[0];
  insist(
    row.id === cost.id &&
      row.run_id === cost.runId &&
      row.timestamp === cost.timestamp &&
      row.provider === cost.provider &&
      row.model === cost.model &&
      row.cost_usd === cost.costUsd &&
      row.input_tokens === (cost.inputTokens ?? null) &&
      row.output_tokens === (cost.outputTokens ?? null) &&
      row.total_tokens ===
        (cost.inputTokens === undefined || cost.outputTokens === undefined
          ? null
          : Number(cost.inputTokens) + Number(cost.outputTokens)),
  );
  return cost.costUsd;
}

function diagnosticTransition(
  raw: RawHistory,
  dispatch: RawCallRow,
  failure: RawCallRow,
  receipt: Row,
): void {
  const index = raw.journal.findIndex((row) => row.operation_id === failure.operation_id);
  const previous = raw.journal[index - 1];
  const event = raw.journal[index];
  insist(
    index > 0 &&
      previous.operation_id === dispatch.operation_id &&
      event.operation_type === 'call_failure' &&
      event.root_revision === Number(previous.root_revision) + 1,
  );
  const before = strictObject(strictObject(decodeRowBlob(previous, 'arguments')).child);
  const after = strictObject(strictObject(decodeRowBlob(event, 'arguments')).child);
  const checkpoint = strictObject(before.checkpoint);
  const turn = strictObject(checkpoint.openTurn);
  insist(Array.isArray(turn.actors) && turn.ordinal === failure.turn_ordinal);
  const actor = strictObject(turn.actors[Number(failure.actor_index)]);
  insist(strictSame(actor.progress, { state: 'dispatched', callId: failure.call_id }));
  const expected = structuredClone(checkpoint);
  const expectedTurn = strictObject(expected.openTurn);
  insist(Array.isArray(expectedTurn.actors));
  strictObject(expectedTurn.actors[Number(failure.actor_index)]).progress = {
    state: 'uncertain',
    callId: failure.call_id,
    error: receipt.error,
  };
  expected.revision = Number(checkpoint.revision) + 1;
  insist(strictSame(after.checkpoint, expected));
}

function diagnosticShape(raw: RawHistory, failure: RawCallRow): void {
  const failureIndex = raw.journal.findIndex(
    (event) => event.operation_id === failure.operation_id,
  );
  const prefix = raw.journal.slice(0, failureIndex);
  insist(
    failureIndex === 3 &&
      raw.journal.length === failureIndex + 3 &&
      strictSame(
        prefix.map((event) => event.operation_type),
        ['launch', 'open', 'call_dispatch'],
      ) &&
      raw.journal[failureIndex + 1].operation_type === 'drain' &&
      raw.journal[failureIndex + 2].operation_type === 'error' &&
      raw.outcomes.length === 0 &&
      raw.transcripts.length === 0 &&
      raw.runs.length === 2 &&
      raw.checkpoints.length === 1 &&
      raw.roots[0].root_revision === raw.journal.length &&
      raw.runs.some(
        (row) =>
          row.id === failure.root_id && row.parent_run_id === null && row.status === 'errored',
      ) &&
      raw.runs.some((row) => row.id === failure.child_id && row.parent_run_id === failure.root_id),
  );
  const attempt = raw.attempts[0];
  const drain = strictObject(
    strictObject(decodeRowBlob(raw.journal[failureIndex + 1], 'arguments')).arguments,
  );
  insist(
    (drain.state === 'drained' || drain.state === 'orphaned') &&
      attempt.state === drain.state &&
      raw.journal.every((event, index) => event.root_revision === index + 1),
  );
}

function diagnosticProbeJournal(raw: RawHistory, launch: StrictV2Bytes): StrictV2Bytes[] {
  const attempt = raw.attempts[0];
  const probe = [launch];
  const suffix = [
    {
      type: 'drain',
      ownerPid: attempt.worker_pid,
      processIdentity: attempt.process_identity,
      state: attempt.state,
    },
    { type: 'error' },
  ];
  for (const [index, event] of suffix.entries()) {
    const row = raw.journal[4 + index];
    probe.push(
      strictV2Encode({
        version: 2,
        rootId: row.root_id,
        revision: probe.length + 1,
        generation: row.generation,
        operationId: row.operation_id,
        previousSha256: probe[probe.length - 1].sha256,
        event,
      }),
    );
  }
  return probe;
}

function diagnosticProbe(
  raw: RawHistory,
  failure: Row,
  snapshot: StrictV2Snapshot,
  initial: ChildCheckpoint,
  launch: StrictV2Bytes,
): StrictV2History {
  const attempt = raw.attempts[0];
  const probe = diagnosticProbeJournal(raw, launch);
  return {
    snapshot: strictV2Encode(snapshot),
    journal: probe,
    operationReceipts: [raw.journal[0], raw.journal[4], raw.journal[5]].map((row, index) => ({
      operationId: String(row.operation_id),
      journalSha256: probe[index].sha256,
    })),
    root: {
      id: String(failure.root_id),
      status: 'errored',
      revision: 3,
      capUsd: Number(raw.roots[0].full_cap),
      spendUsd: 0,
    },
    children: [
      {
        childId: String(failure.child_id),
        parentId: String(failure.root_id),
        terminal: false,
        checkpoint: strictV2Encode(initial),
      },
    ],
    attempts: [
      {
        rootId: String(attempt.root_id),
        generation: Number(attempt.generation),
        ownerPid: Number(attempt.worker_pid),
        processIdentity: String(attempt.process_identity),
        state: attempt.state as 'drained' | 'orphaned',
      },
    ],
    calls: [],
    costs: [],
    transcripts: [],
    outcomes: [],
  };
}

function diagnosticPrefix(
  raw: RawHistory,
  dispatch: RawCallRow,
  failure: RawCallRow,
  binding: StrictV2Compatibility,
  replay: StrictV2ReplayContract,
): void {
  diagnosticShape(raw, failure);
  const snapshot = decodeRowBlob(raw.roots[0], 'snapshot') as StrictV2Snapshot;
  insist(snapshot.run.children.length === 1 && snapshot.run.children[0].id === failure.child_id);
  const journal = buildJournal(raw.journal.slice(0, 3), [dispatch]).bytes;
  const state = replay.initial(snapshot);
  const initial = state.children.get(String(failure.child_id));
  insist(initial);
  const history = diagnosticProbe(raw, failure, snapshot, initial, journal[0]);
  insist(replay.validate(history, binding).ok);
  for (const bytes of journal) {
    const entry = strictV2Decode(bytes) as StrictV2JournalEntry;
    replay.replay(state, entry.event, entry.generation);
  }
}

/** Diagnose one uncertain failure after a semantically verified clean prefix. Never authorizes execution. */
export function diagnoseStrictV2UncertainHistory(
  db: Database.Database,
  rootId: string,
  binding: StrictV2Compatibility,
  replay: StrictV2ReplayContract,
): StrictV2UncertainDiagnostic {
  const read = () => {
    const raw = collectVerifiedRawHistory(db, rootId);
    checkStrictV2PersistedEvidence(raw, rootId);
    const { dispatch, failure } = diagnosticCall(raw);
    const receipt = strictObject(decodeRowBlob(failure, 'receipt'));
    insist(
      strictSame(Object.keys(receipt).sort(), ['cost', 'error']) &&
        typeof receipt.error === 'string',
    );
    diagnosticPrefix(raw, dispatch, failure, binding, replay);
    diagnosticTransition(raw, dispatch, failure, receipt);
    const recordedCostUsd = diagnosticCost(raw, failure, receipt);
    return {
      kind: 'uncertain' as const,
      admissionAllowed: false as const,
      callId: String(failure.call_id),
      childId: String(failure.child_id),
      recordedCostUsd,
    };
  };
  return db.inTransaction ? read() : db.transaction(read).deferred();
}

/** Diagnostic only: success does not authorize admission or establish owner liveness. */
export function adaptVerifiedStrictV2History(
  db: Database.Database,
  rootId: string,
): StrictV2History {
  const read = () => {
    const raw = collectVerifiedRawHistory(db, rootId);
    checkStrictV2PersistedEvidence(raw, rootId);
    const history = adaptStrictV2RawHistory(db, rootId);
    const expected = buildStrictV2Outcomes(raw.outcomes);
    if (strictV2Encode(history.outcomes).json !== strictV2Encode(expected).json)
      throw new Error('Inconsistent strict v2 outcome projection');
    history.outcomes = buildStrictV2Outcomes(
      raw.outcomes.map((outcome) => ({
        ...outcome,
        run_id: outcome.id,
      })),
    );
    return history;
  };
  return db.inTransaction ? read() : db.transaction(read).deferred();
}
