import type { StrictWorkerIdentity, StrictWorkerWrites } from '../types/strict-worker-contract.js';
import type {
  ActorResult,
  ChildCheckpoint,
  CostRecord,
  OpenTurn,
  Write,
} from '../types/run-store.js';
import type { TranscriptEntry } from '../types/engine.js';
import type { StrictV2Snapshot } from '../types/strict-v2-history.js';
import { pricingDay } from '../types/pricing-day.js';
import { decodeCanonicalBlob } from './strict-v2-canonical.js';
import { strictV2Decode } from '../types/strict-v2-canonical.js';
import { validStrictV2DispatchBound } from '../types/strict-v2-dispatch.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing-adapter.js';
import { publishStrictV2Settlement, recordStrictV2Call } from './strict-v2-calls.js';
import {
  assertStrictV2DispatchBudget,
  strictV2PersistedCapRefuses,
} from './strict-v2-dispatch-budget.js';
import {
  append,
  atomic,
  loadForWrite,
  makeNextCheckpoint,
  makeUpdatedActors,
  type AdapterOpts,
} from './strict-v2-worker-context.js';

interface ActorWriteContext {
  opts: AdapterOpts;
}

function assertSettlementPricingDay(
  opts: AdapterOpts,
  rootId: string,
  timestamp: string,
  childId: string,
  turnOrdinal: number,
  actorIndex: number,
  callId: string,
): void {
  if (opts.settlementPricing !== undefined) {
    assertGenerationSettlementPricingDay(
      opts,
      rootId,
      timestamp,
      childId,
      turnOrdinal,
      actorIndex,
      callId,
    );
    return;
  }
  const row = opts.db
    .prepare('SELECT snapshot_bytes, snapshot_sha256 FROM strict_v2_roots WHERE root_id = ?')
    .get(rootId) as { snapshot_bytes: Buffer; snapshot_sha256: string } | undefined;
  if (!row) throw new Error('Strict v2 snapshot missing');
  const snapshot = decodeCanonicalBlob(row.snapshot_bytes, row.snapshot_sha256) as StrictV2Snapshot;
  const pricing = snapshot?.pricing;
  if (!pricing || typeof pricing !== 'object') throw new Error('Strict v2 pricing missing');
  if (!Object.hasOwn(pricing, 'policy')) return;
  const policy = pricing.policy;
  const date = timestamp.slice(0, 10);
  if (
    !policy ||
    typeof policy !== 'object' ||
    pricingDay(policy.validFrom) === undefined ||
    pricingDay(policy.validThrough) === undefined ||
    pricingDay(date) === undefined ||
    typeof policy.validFrom !== 'string' ||
    typeof policy.validThrough !== 'string' ||
    date < policy.validFrom ||
    date > policy.validThrough
  )
    throw new Error('Strict v2 settlement outside pricing window');
}

function assertGenerationSettlementPricingDay(
  opts: AdapterOpts,
  rootId: string,
  timestamp: string,
  childId: string,
  turnOrdinal: number,
  actorIndex: number,
  callId: string,
): void {
  if (opts.settlementPricing === undefined) return;
  const { compatibility, contract } = opts.settlementPricing;
  const { history, records, state } = adaptExperimentalPersistedGenerationPricing(
    opts.db,
    rootId,
    compatibility,
    contract,
  );
  const record = records.find((item) => item.generation === opts.generation);
  if (!record) throw new Error('Strict v2 settlement generation pricing missing');
  const evidence = strictV2Decode(record.evidence) as {
    policy?: { validFrom?: unknown; validThrough?: unknown; provider?: unknown; model?: unknown };
  };
  const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
  const policy = evidence?.policy;
  const date = timestamp.slice(0, 10);
  const call = state.calls.find((item) => item.callId === callId);
  const last = history.journal.at(-1);
  const entry =
    last &&
    (strictV2Decode(last) as {
      event: { type: string; callId?: string; bound?: unknown };
    });
  const bound = entry?.event.bound;
  if (
    state.status !== 'running' ||
    state.attempts.at(-1)?.state !== 'active' ||
    state.attempts.at(-1)?.generation !== opts.generation ||
    state.calls.filter((item) => item.state === 'dispatched').length !== 1 ||
    state.calls.some((item) => item.state !== 'committed' && item.callId !== callId) ||
    call?.state !== 'dispatched' ||
    call.generation !== opts.generation ||
    call.childId !== childId ||
    call.turnOrdinal !== turnOrdinal ||
    call.actorIndex !== actorIndex ||
    entry?.event.type !== 'dispatch' ||
    entry.event.callId !== callId ||
    !validStrictV2DispatchBound(bound) ||
    !('pricingDate' in bound) ||
    bound.pricingDate !== date
  )
    throw new Error('Invalid strict v2 settlement in-flight boundary');
  assertGenerationPricingWindow(policy, snapshot, date);
}

function assertGenerationPricingWindow(
  policy:
    | { validFrom?: unknown; validThrough?: unknown; provider?: unknown; model?: unknown }
    | undefined,
  snapshot: StrictV2Snapshot,
  date: string,
): void {
  if (
    !policy ||
    policy.provider !== snapshot.run.provider.provider ||
    policy.model !== snapshot.run.provider.model ||
    pricingDay(policy.validFrom) === undefined ||
    pricingDay(policy.validThrough) === undefined ||
    pricingDay(date) === undefined ||
    typeof policy.validFrom !== 'string' ||
    typeof policy.validThrough !== 'string' ||
    date < policy.validFrom ||
    date > policy.validThrough
  )
    throw new Error('Strict v2 settlement outside pricing window');
}

function assertSettlementCompletion(opts: AdapterOpts, rootId: string, callId: string): void {
  if (opts.settlementPricing === undefined) return;
  const { compatibility, contract } = opts.settlementPricing;
  const { state } = adaptExperimentalPersistedGenerationPricing(
    opts.db,
    rootId,
    compatibility,
    contract,
  );
  if (
    state.status !== 'running' ||
    state.attempts.at(-1)?.state !== 'active' ||
    state.attempts.at(-1)?.generation !== opts.generation ||
    state.calls.some((call) => call.state !== 'committed') ||
    state.calls.find((call) => call.callId === callId)?.state !== 'committed'
  )
    throw new Error('Invalid strict v2 settlement completion boundary');
}

function settlementTranscript(
  db: AdapterOpts['db'],
  openTurn: OpenTurn,
  index: number,
  callId: string,
  result: ActorResult,
  childId: string,
  timestamp: string,
): TranscriptEntry | null {
  const actor = openTurn.actors[index];
  if (!actor) throw new Error('Invalid actor');
  const sequence = db
    .prepare(
      'SELECT COALESCE(MAX(sequence_number), 0) + 1 AS next FROM transcripts WHERE run_id = ?',
    )
    .get(childId) as { next: number };
  return openTurn.visible
    ? {
        id: `strict:${callId}`,
        run_id: childId,
        sequence_number: sequence.next,
        actor: actor.actorId,
        act_type: result.actType,
        content: result.content,
        is_ai_generated: result.isAiGenerated,
        phase_id: openTurn.phaseId,
        turn_act: openTurn.turn.act,
        timestamp,
      }
    : null;
}

function dispatchActor(
  context: ActorWriteContext,
  owner: StrictWorkerIdentity,
  write: Write,
  index: number,
  callId: string,
  bound: Parameters<StrictWorkerWrites['dispatchActor']>[4],
): ReturnType<StrictWorkerWrites['dispatchActor']> {
  const { opts } = context;
  const { db, costGuard } = opts;
  const rootId = write.lease.rootId;
  const cp = loadForWrite(opts, owner, write);

  if (opts.requireDispatchBound && bound === undefined)
    throw new Error('Dispatch blocked: bounded request required');
  if (
    bound &&
    'pricingDate' in bound &&
    bound.pricingDate !== new Date().toISOString().slice(0, 10)
  )
    throw new Error('Dispatch blocked: prepared pricing day changed');
  const openTurn = cp.openTurn;
  if (!openTurn) throw new Error('Cannot dispatch without open turn');

  const updatedActors = makeUpdatedActors(openTurn.actors, index, 'dispatched', callId);
  if (assertStrictV2DispatchBudget(db, rootId, costGuard, bound) === 'cap_refused') {
    if (bound === undefined || !strictV2PersistedCapRefuses(db, rootId, bound))
      return { kind: 'cap_refused' };
    const next = makeNextCheckpoint(cp, openTurn, cp.machine, null);
    append(
      opts,
      owner,
      'cap_refusal',
      rootId,
      write.childId,
      { actorIndex: index, bound },
      cp,
      next,
    );
    return { kind: 'cap_refused', checkpoint: next };
  }
  const nextOpenTurn = { ...openTurn, actors: updatedActors };

  const next = makeNextCheckpoint(cp, nextOpenTurn, cp.machine, null);
  const receipt = bound === undefined ? {} : { bound };
  const args = {
    callId,
    phase: 'dispatch' as const,
    childId: write.childId,
    turnOrdinal: openTurn.ordinal,
    actorIndex: index,
    receipt,
  };
  const operationId = append(opts, owner, 'call_dispatch', rootId, write.childId, args, cp, next);
  recordStrictV2Call(db, { ...args, operationId, rootId, generation: opts.generation });
  return { kind: 'created', checkpoint: next };
}

function succeededCheckpoint(
  checkpoint: ChildCheckpoint,
  openTurn: OpenTurn,
  index: number,
  callId: string,
  result: ActorResult,
  complete: boolean,
): ChildCheckpoint {
  const actors = makeUpdatedActors(openTurn.actors, index, 'succeeded', callId, result, complete);
  return makeNextCheckpoint(checkpoint, { ...openTurn, actors }, checkpoint.machine, null);
}

function actorSucceeded(
  context: ActorWriteContext,
  owner: StrictWorkerIdentity,
  write: Write,
  index: number,
  callId: string,
  result: ActorResult,
  cost: CostRecord | null,
  complete: boolean,
): { checkpoint: ChildCheckpoint; transcript: TranscriptEntry | null } {
  const { opts } = context;
  const { db } = opts;
  const rootId = write.lease.rootId;
  const cp = loadForWrite(opts, owner, write);
  const openTurn = cp.openTurn;
  if (!openTurn) throw new Error('Cannot succeed without open turn');
  if (complete && (!cost || !Number.isFinite(cost.costUsd) || cost.costUsd < 0))
    throw new Error('Complete cost requires a valid cost record');

  const next = succeededCheckpoint(cp, openTurn, index, callId, result, complete);
  const timestamp = new Date().toISOString();
  assertSettlementPricingDay(
    opts,
    rootId,
    timestamp,
    write.childId,
    openTurn.ordinal,
    index,
    callId,
  );
  const transcript = settlementTranscript(
    db,
    openTurn,
    index,
    callId,
    result,
    write.childId,
    timestamp,
  );
  const receipt = { result, cost: cost ? { ...cost, timestamp } : null, transcript, complete };
  const args = {
    callId,
    phase: 'success' as const,
    childId: write.childId,
    turnOrdinal: openTurn.ordinal,
    actorIndex: index,
    receipt,
  };
  const operationId = append(opts, owner, 'call_success', rootId, write.childId, args, cp, next);
  recordStrictV2Call(db, { ...args, operationId, rootId, generation: opts.generation });
  publishStrictV2Settlement(db, callId, write.childId, cost, transcript, timestamp);
  assertSettlementCompletion(opts, rootId, callId);
  return { checkpoint: next, transcript };
}

function actorFailed(
  context: ActorWriteContext,
  owner: StrictWorkerIdentity,
  write: Write,
  index: number,
  callId: string,
  error: string,
  cost: CostRecord | null,
): ChildCheckpoint {
  const { opts } = context;
  const { db } = opts;
  const rootId = write.lease.rootId;
  const cp = loadForWrite(opts, owner, write);
  const openTurn = cp.openTurn;
  if (!openTurn) throw new Error('Cannot fail without open turn');

  const updatedActors = makeUpdatedActors(
    openTurn.actors,
    index,
    'uncertain',
    callId,
    undefined,
    undefined,
    error,
  );
  const nextOpenTurn = { ...openTurn, actors: updatedActors };

  const next = makeNextCheckpoint(cp, nextOpenTurn, cp.machine, null);
  const timestamp = new Date().toISOString();
  const receipt = { error, cost: cost ? { ...cost, timestamp } : null };
  const args = {
    callId,
    phase: 'failure' as const,
    childId: write.childId,
    turnOrdinal: openTurn.ordinal,
    actorIndex: index,
    receipt,
  };
  const operationId = append(opts, owner, 'call_failure', rootId, write.childId, args, cp, next);
  recordStrictV2Call(db, { ...args, operationId, rootId, generation: opts.generation });
  publishStrictV2Settlement(db, callId, write.childId, cost, null, timestamp);
  return next;
}

/** Worker-facing results are returned only after an outermost commit. */
export function createStrictV2ActorWrites(
  opts: AdapterOpts,
): Pick<StrictWorkerWrites, 'dispatchActor' | 'actorSucceeded' | 'actorFailed'> {
  const { db } = opts;
  const context = { opts };
  return {
    dispatchActor: (...args) => atomic(db, () => dispatchActor(context, ...args)),
    actorSucceeded: (...args) => atomic(db, () => actorSucceeded(context, ...args)),
    actorFailed: (...args) => atomic(db, () => actorFailed(context, ...args)),
  };
}
