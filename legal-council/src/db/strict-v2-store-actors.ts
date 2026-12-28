import type { StrictWorkerIdentity, StrictWorkerWrites } from '../types/strict-worker-contract.js';
import type {
  ActorResult,
  ChildCheckpoint,
  CostRecord,
  OpenTurn,
  Write,
} from '../types/run-store.js';
import type { TranscriptEntry } from '../types/engine.js';
import { PricingDayChanged } from '../types/pricing-day.js';
import { strictV2Write } from './strict-v2-connection.js';
import { publishStrictV2Settlement, recordStrictV2Call } from './strict-v2-calls.js';
import {
  assertStrictV2DispatchBudget,
  strictV2PersistedCapRefuses,
} from './strict-v2-dispatch-budget.js';
import {
  append,
  loadForWrite,
  makeNextCheckpoint,
  makeUpdatedActors,
  type AdapterOpts,
} from './strict-v2-worker-context.js';

export interface StoreWriteContext {
  options: AdapterOpts;
  verifyInFlight: (rootId: string, callId: string) => void;
  requireOwner: (owner: Readonly<StrictWorkerIdentity>) => void;
  validate: (rootId: string) => void;
  schema: () => void;
}

type Settlement = { kind: 'success'; result: ActorResult; complete: boolean } | { kind: 'failure' };

class RejectedActorSuccess extends Error {}

function recordDispatch(
  context: StoreWriteContext,
  owner: StrictWorkerIdentity,
  write: Write,
  index: number,
  callId: string,
  bound: Parameters<StrictWorkerWrites['dispatchActor']>[4],
  cp: ChildCheckpoint,
  next: ChildCheckpoint,
): void {
  const { options } = context;
  const args = {
    callId,
    phase: 'dispatch' as const,
    childId: write.childId,
    turnOrdinal: cp.openTurn!.ordinal,
    actorIndex: index,
    receipt: bound === undefined ? {} : { bound },
  };
  const operationId = append(
    options,
    owner,
    'call_dispatch',
    write.lease.rootId,
    write.childId,
    args,
    cp,
    next,
  );
  recordStrictV2Call(options.db, {
    ...args,
    operationId,
    rootId: write.lease.rootId,
    generation: options.generation,
  });
}

function dispatch(
  context: StoreWriteContext,
  owner: StrictWorkerIdentity,
  write: Write,
  index: number,
  callId: string,
  bound: Parameters<StrictWorkerWrites['dispatchActor']>[4],
): ReturnType<StrictWorkerWrites['dispatchActor']> {
  const { options } = context;
  const { db } = options;
  context.requireOwner(owner);
  return strictV2Write(db, () => {
    context.validate(write.lease.rootId);
    const cp = loadForWrite(options, owner, write);
    const turn = cp.openTurn;
    if (
      !turn ||
      cp.terminal ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      typeof callId !== 'string' ||
      !callId ||
      callId.length > 512
    )
      throw new Error('Invalid actor dispatch');
    if (options.requireDispatchBound && bound === undefined)
      throw new Error('Dispatch blocked: bounded request required');
    assertCurrentPricingDay(bound);
    const actors = makeUpdatedActors(turn.actors, index, 'dispatched', callId);
    if (
      assertStrictV2DispatchBudget(db, write.lease.rootId, options.costGuard, bound) ===
      'cap_refused'
    ) {
      if (bound === undefined || !strictV2PersistedCapRefuses(db, write.lease.rootId, bound))
        return { kind: 'cap_refused' };
      const next = makeNextCheckpoint(cp, turn, cp.machine, null);
      append(
        options,
        owner,
        'cap_refusal',
        write.lease.rootId,
        write.childId,
        {
          actorIndex: index,
          bound,
        },
        cp,
        next,
      );
      context.validate(write.lease.rootId);
      return { kind: 'cap_refused', checkpoint: next };
    }
    const next = makeNextCheckpoint(cp, { ...turn, actors }, cp.machine, null);
    recordDispatch(context, owner, write, index, callId, bound, cp, next);
    context.verifyInFlight(write.lease.rootId, callId);
    return { kind: 'created', checkpoint: next };
  });
}

function assertCurrentPricingDay(bound: Parameters<StrictWorkerWrites['dispatchActor']>[4]): void {
  if (
    bound &&
    'pricingDate' in bound &&
    bound.pricingDate !== new Date().toISOString().slice(0, 10)
  )
    throw new PricingDayChanged();
}

function transcriptFor(
  options: AdapterOpts,
  turn: OpenTurn,
  index: number,
  callId: string,
  childId: string,
  outcome: Settlement,
  timestamp: string,
): TranscriptEntry | null {
  if (outcome.kind !== 'success' || !turn.visible) return null;
  const sequence = options.db
    .prepare('SELECT COALESCE(MAX(sequence_number), 0) + 1 FROM transcripts WHERE run_id = ?')
    .pluck()
    .get(childId);
  return {
    id: `strict:${callId}`,
    run_id: childId,
    sequence_number: Number(sequence),
    actor: turn.actors[index].actorId,
    act_type: outcome.result.actType,
    content: outcome.result.content,
    is_ai_generated: outcome.result.isAiGenerated,
    phase_id: turn.phaseId,
    turn_act: turn.turn.act,
    timestamp,
  };
}

function recordSettlement(
  context: StoreWriteContext,
  owner: StrictWorkerIdentity,
  write: Write,
  before: ChildCheckpoint,
  after: ChildCheckpoint,
  args: {
    callId: string;
    phase: 'success' | 'failure';
    childId: string;
    turnOrdinal: number;
    actorIndex: number;
    receipt: unknown;
  },
): void {
  const { options } = context;
  const operationId = append(
    options,
    owner,
    `call_${args.phase}`,
    write.lease.rootId,
    write.childId,
    args,
    before,
    after,
  );
  recordStrictV2Call(options.db, {
    ...args,
    operationId,
    rootId: write.lease.rootId,
    generation: options.generation,
  });
}

function settleTransaction(
  context: StoreWriteContext,
  owner: StrictWorkerIdentity,
  write: Write,
  index: number,
  callId: string,
  outcome: Settlement,
  cost: CostRecord | null,
): { checkpoint: ChildCheckpoint; transcript: TranscriptEntry | null } {
  const { options } = context;
  const { db } = options;
  context.schema();
  context.verifyInFlight(write.lease.rootId, callId);
  const cp = loadForWrite(options, owner, write);
  const turn = cp.openTurn;
  if (!turn || !Number.isSafeInteger(index) || index < 0)
    throw new Error('Invalid actor settlement');
  if (outcome.kind === 'success' && outcome.complete && !cost)
    throw new Error('Complete cost requires a record');
  const error = 'Provider or resolution failed; outcome uncertain';
  const actors =
    outcome.kind === 'success'
      ? makeUpdatedActors(turn.actors, index, 'succeeded', callId, outcome.result, outcome.complete)
      : makeUpdatedActors(turn.actors, index, 'uncertain', callId, undefined, undefined, error);
  const next = makeNextCheckpoint(cp, { ...turn, actors }, cp.machine, null);
  const timestamp = new Date().toISOString();
  const transcript = transcriptFor(options, turn, index, callId, write.childId, outcome, timestamp);
  const receipt =
    outcome.kind === 'success'
      ? {
          result: outcome.result,
          cost: cost ? { ...cost, timestamp } : null,
          transcript,
          complete: outcome.complete,
        }
      : { error, cost: cost ? { ...cost, timestamp } : null };
  const phase: 'success' | 'failure' = outcome.kind === 'success' ? 'success' : 'failure';
  const args = {
    callId,
    phase,
    childId: write.childId,
    turnOrdinal: turn.ordinal,
    actorIndex: index,
    receipt,
  };
  recordSettlement(context, owner, write, cp, next, args);
  publishStrictV2Settlement(db, callId, write.childId, cost, transcript, timestamp);
  if (outcome.kind === 'success' && outcome.complete) {
    try {
      context.validate(write.lease.rootId);
    } catch (error) {
      throw new RejectedActorSuccess('Strict v2 actor success rejected', { cause: error });
    }
  }
  return { checkpoint: next, transcript };
}

function settle(
  context: StoreWriteContext,
  owner: StrictWorkerIdentity,
  write: Write,
  index: number,
  callId: string,
  outcome: Settlement,
  cost: CostRecord | null,
): { checkpoint: ChildCheckpoint; transcript: TranscriptEntry | null } {
  context.requireOwner(owner);
  const db = context.options.db;
  let rejected: RejectedActorSuccess | undefined;
  const result = strictV2Write(db, () => {
    if (outcome.kind === 'success' && !outcome.complete) {
      rejected = new RejectedActorSuccess('Strict v2 actor cost incomplete');
      return settleTransaction(context, owner, write, index, callId, { kind: 'failure' }, cost);
    }
    db.exec('SAVEPOINT strict_v2_actor_success');
    try {
      const settled = settleTransaction(context, owner, write, index, callId, outcome, cost);
      db.exec('RELEASE strict_v2_actor_success');
      return settled;
    } catch (error) {
      if (!(error instanceof RejectedActorSuccess)) throw error;
      db.exec('ROLLBACK TO strict_v2_actor_success');
      db.exec('RELEASE strict_v2_actor_success');
      rejected = error;
      return settleTransaction(context, owner, write, index, callId, { kind: 'failure' }, cost);
    }
  });
  if (rejected) throw rejected;
  return result;
}

export function createStrictV2StoreActorWrites(
  context: StoreWriteContext,
): Pick<StrictWorkerWrites, 'dispatchActor' | 'actorSucceeded' | 'actorFailed'> {
  return {
    dispatchActor: (owner, write, index, callId, bound) =>
      dispatch(context, owner, write, index, callId, bound),
    actorSucceeded: (owner, write, index, callId, result, cost, complete) =>
      settle(context, owner, write, index, callId, { kind: 'success', result, complete }, cost),
    actorFailed: (owner, write, index, callId, _error, cost) =>
      settle(context, owner, write, index, callId, { kind: 'failure' }, cost).checkpoint,
  };
}
