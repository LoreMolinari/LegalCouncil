import type Database from 'better-sqlite3';
import { checkLegacyCallConflicts } from './strict-legacy-call-conflicts.js';
import type { TranscriptEntry } from '../types/engine.js';
import type { ChildCheckpoint, RunStore, Write } from '../types/run-store.js';
import {
  canonicalJson,
  verifyCanonicalJson,
  withStrictWrite,
  type StrictWriteContext,
} from './strict-integrity.js';
import {
  actorTurn,
  insertActorCost,
  saveActorCheckpoint,
  validCost,
  validResult,
  validateSpend,
} from './strict-actors-helpers.js';
import {
  findActorReceipt,
  insertActorReceipt,
  validateActorReplay,
  validateDispatchBeforeSettlement,
  type ActorAction as Action,
  type ActorReply,
} from './strict-actors-receipts.js';
import {
  readActorView,
  validateView,
  validId,
  type ActorView,
  type StrictActorValidator,
} from './strict-actors-view.js';

export type StrictActorOperations = Pick<
  RunStore,
  'dispatchActor' | 'actorSucceeded' | 'actorFailed'
>;
type CallRow = {
  root_id: string;
  generation: number;
  child_id: string;
  turn_ordinal: number;
  actor_index: number;
  state: string;
};

function currentCall(db: Database.Database, callId: string): CallRow | undefined {
  return db
    .prepare(
      'SELECT root_id, generation, child_id, turn_ordinal, actor_index, state FROM strict_calls WHERE call_id = ?',
    )
    .get(callId) as CallRow | undefined;
}
function checkCall(row: CallRow | undefined, write: Write, action: Action, ordinal: number): void {
  if (
    !row ||
    row.root_id !== write.lease.rootId ||
    row.generation !== write.lease.epoch ||
    row.child_id !== write.childId ||
    row.turn_ordinal !== ordinal ||
    row.actor_index !== action.actorIndex ||
    row.state !== 'dispatched'
  )
    throw new Error('Call conflict or missing durable receipt');
}
type SettledCall = {
  call_id: string;
  state: string;
  payload_json: string | null;
  payload_sha256: string | null;
};

/** Recheck immutable publication even when a sibling's open turn has been retired. */
function checkSettledCall(db: Database.Database, view: ActorView, row: SettledCall): void {
  if (
    row.state !== 'committed' ||
    !verifyCanonicalJson(row.payload_json, row.payload_sha256) ||
    typeof row.payload_json !== 'string'
  )
    throw new Error('Ambiguous call blocks dispatch');
  const p = JSON.parse(row.payload_json) as {
    write: Write;
    actorIndex: number;
    callId: string;
    result: Extract<Action, { kind: 'success' }>['result'];
    cost: Extract<Action, { kind: 'success' }>['cost'];
    costComplete: boolean;
  };
  if (!p?.write?.lease || p.callId !== row.call_id || p.costComplete !== true || !p.cost)
    throw new Error('Ambiguous call blocks dispatch');
  const current = view.checkpoints.find((cp) => cp.childId === p.write.childId);
  if (!current || p.write.lease.rootId !== view.snapshot.root.id)
    throw new Error('Ambiguous call blocks dispatch');
  const action: Action = {
    kind: 'success',
    actorIndex: p.actorIndex,
    callId: p.callId,
    result: p.result,
    cost: p.cost,
    costComplete: p.costComplete,
  };
  const receipt = findActorReceipt(db, p.write, action);
  if (!receipt) throw new Error('Ambiguous call blocks dispatch');
  validateActorReplay(db, p.write, action, receipt, view.snapshot.provider, current);
}

function noAmbiguity(db: Database.Database, view: ActorView): void {
  for (const cp of view.checkpoints) {
    for (const actor of cp.openTurn?.actors ?? []) {
      const p = actor.progress;
      if (
        p.state === 'dispatched' ||
        p.state === 'uncertain' ||
        (p.state === 'succeeded' && p.costComplete !== true)
      )
        throw new Error('Ambiguous call blocks dispatch');
    }
  }
  const calls = db
    .prepare(
      `SELECT c.call_id, c.state, r.payload_json, r.payload_sha256
       FROM strict_calls c LEFT JOIN strict_call_receipts r
       ON r.call_id = c.call_id AND r.operation = 'success' WHERE c.root_id = ?`,
    )
    .all(view.snapshot.root.id) as SettledCall[];
  for (const call of calls) checkSettledCall(db, view, call);
}
function nextSequence(db: Database.Database, childId: string): number {
  const sequence = db
    .prepare(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT sequence_number) AS distinct_n,
    COALESCE(MAX(sequence_number), 0) AS maximum, COALESCE(MIN(sequence_number), 1) AS minimum
    FROM transcripts WHERE run_id = ?`,
    )
    .get(childId) as {
    n: number;
    distinct_n: number;
    maximum: number;
    minimum: number;
  };
  if (
    !Number.isSafeInteger(sequence.maximum) ||
    sequence.maximum >= Number.MAX_SAFE_INTEGER ||
    sequence.minimum < 1 ||
    sequence.distinct_n !== sequence.n
  )
    throw new Error('Invalid transcript sequence');
  return sequence.maximum + 1;
}
function transcript(
  db: Database.Database,
  cp: ChildCheckpoint,
  action: Extract<Action, { kind: 'success' }>,
  now: string,
): TranscriptEntry | null {
  const turn = cp.openTurn!;
  if (!turn.visible) return null;
  const entry: TranscriptEntry = {
    id: `strict:${action.callId}`,
    run_id: cp.childId,
    sequence_number: nextSequence(db, cp.childId),
    actor: turn.actors[action.actorIndex].actorId,
    act_type: action.result.actType,
    content: action.result.content,
    is_ai_generated: action.result.isAiGenerated,
    phase_id: turn.phaseId,
    turn_act: turn.turn.act,
    timestamp: now,
  };
  const inserted = db
    .prepare(
      `INSERT INTO transcripts (id, run_id, sequence_number, actor, act_type, content, is_ai_generated, phase_id, turn_act, timestamp, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.id,
      entry.run_id,
      entry.sequence_number,
      entry.actor,
      entry.act_type,
      entry.content,
      entry.is_ai_generated ? 1 : 0,
      entry.phase_id,
      entry.turn_act,
      now,
      now,
    );
  if (inserted.changes !== 1) throw new Error('Transcript insert failed');
  const row = db
    .prepare(
      `SELECT id, run_id, sequence_number, actor, act_type, content,
    is_ai_generated, phase_id, turn_act, timestamp, created_at FROM transcripts WHERE id = ?`,
    )
    .get(entry.id);
  if (
    canonicalJson(row) !==
    canonicalJson({ ...entry, is_ai_generated: entry.is_ai_generated ? 1 : 0, created_at: now })
  )
    throw new Error('Transcript insert mismatch');
  return entry;
}

function settle(
  db: Database.Database,
  view: ActorView,
  write: Write,
  cp: ChildCheckpoint,
  action: Exclude<Action, { kind: 'dispatch' }>,
  existing: CallRow | undefined,
): TranscriptEntry | null {
  const turn = actorTurn(cp, action.actorIndex);
  const actor = turn.actors[action.actorIndex];
  checkCall(existing, write, action, turn.ordinal);
  validateDispatchBeforeSettlement(db, write, action, cp, view.snapshot.provider);
  if (action.cost !== null && action.cost?.id !== action.callId)
    throw new Error('Cost identity must equal call ID');
  if (actor.progress.state !== 'dispatched' || actor.progress.callId !== action.callId)
    throw new Error('Actor is not dispatched');
  validCost(
    action.cost,
    write.childId,
    view.snapshot.provider.provider,
    view.snapshot.provider.model,
  );
  if (action.kind === 'success') {
    validResult(action.result);
    if (typeof action.costComplete !== 'boolean' || (action.costComplete && action.cost === null))
      throw new Error('Complete cost required');
  } else if (!validId(action.error)) throw new Error('Redacted error required');
  validateSpend(db, write.lease.rootId, action.cost?.costUsd ?? 0);
  const now = new Date().toISOString();
  if (action.cost) insertActorCost(db, action.cost, now);
  let entry: TranscriptEntry | null = null;
  if (action.kind === 'success') {
    entry = transcript(db, cp, action, now);
    actor.progress = {
      state: 'succeeded',
      callId: action.callId,
      result: action.result,
      costComplete: action.costComplete,
    };
  } else actor.progress = { state: 'uncertain', callId: action.callId, error: action.error };
  const finalState = action.kind === 'success' ? 'committed' : 'uncertain';
  const changed = db
    .prepare("UPDATE strict_calls SET state = ? WHERE call_id = ? AND state = 'dispatched'")
    .run(finalState, action.callId);
  if (changed.changes !== 1 || currentCall(db, action.callId)?.state !== finalState)
    throw new Error('Call update failed');
  return entry;
}

function replayActor(
  db: Database.Database,
  ctx: StrictWriteContext,
  write: Write,
  action: Action,
  validator: StrictActorValidator,
  receipt: ActorReply,
): never {
  const current = db
    .prepare('SELECT revision FROM strict_checkpoints WHERE child_id = ? AND root_id = ?')
    .get(write.childId, write.lease.rootId) as { revision: number } | undefined;
  if (
    !current ||
    !Number.isSafeInteger(current.revision) ||
    current.revision < receipt.checkpoint.revision
  )
    throw new Error('Invalid current actor checkpoint');
  const view = readActorView(db, ctx, { ...write, expectedRevision: current.revision });
  if (
    current.revision === receipt.checkpoint.revision &&
    canonicalJson(view.target) !== canonicalJson(receipt.checkpoint)
  )
    throw new Error('Actor checkpoint differs from receipt');
  validateActorReplay(db, write, action, receipt, view.snapshot.provider, view.target);
  // This injected validator must check current history and all cross-row semantic invariants.
  validateView(validator, db, view, { write, action, ...receipt, replay: true }, 'after');
  // Roll back instead of letting withStrictWrite bump the root revision on replay.
  throw new ActorReplay(receipt);
}

function apply(
  db: Database.Database,
  ctx: StrictWriteContext,
  write: Write,
  action: Action,
  validator?: StrictActorValidator,
): { checkpoint: ChildCheckpoint; transcript: TranscriptEntry | null } {
  if (!validator || typeof validator.validate !== 'function')
    throw new Error('Strict actor validator required');
  const receipt = findActorReceipt(db, write, action);
  if (receipt) replayActor(db, ctx, write, action, validator, receipt);
  const view = readActorView(db, ctx, write);
  validateView(validator, db, view, { write, action }, 'before');
  const cp = structuredClone(view.target);
  const turn = actorTurn(cp, action.actorIndex);
  const actor = turn.actors[action.actorIndex];
  const existing = currentCall(db, action.callId);
  let entry: TranscriptEntry | null = null;
  if (action.kind === 'dispatch') {
    // An existing call without its matching dispatch receipt is never safe to replay.
    if (existing || actor.progress.state !== 'pending')
      throw new Error('Call conflict or missing durable receipt');
    noAmbiguity(db, view);
    if (
      db.prepare('SELECT 1 FROM cost_events WHERE id = ?').get(action.callId) ||
      db.prepare('SELECT 1 FROM transcripts WHERE id = ?').get(`strict:${action.callId}`)
    )
      throw new Error('Call output identity already exists');
    validateSpend(db, write.lease.rootId, 0);
    const inserted = db
      .prepare(
        `INSERT INTO strict_calls (call_id, root_id, generation, child_id, turn_ordinal, actor_index, state)
      VALUES (?, ?, ?, ?, ?, ?, 'dispatched')`,
      )
      .run(
        action.callId,
        write.lease.rootId,
        write.lease.epoch,
        write.childId,
        turn.ordinal,
        action.actorIndex,
      );
    if (inserted.changes !== 1) throw new Error('Call insert failed');
    checkCall(currentCall(db, action.callId), write, action, turn.ordinal);
    actor.progress = { state: 'dispatched', callId: action.callId };
  } else {
    entry = settle(db, view, write, cp, action, existing);
  }
  const checkpoint = saveActorCheckpoint(db, write.lease.rootId, cp);
  insertActorReceipt(db, write, action, { checkpoint, transcript: entry });
  const updated = readActorView(db, ctx, { ...write, expectedRevision: checkpoint.revision });
  if (canonicalJson(updated.target) !== canonicalJson(checkpoint))
    throw new Error('Checkpoint write mismatch');
  validateView(validator, db, updated, { write, action, checkpoint, transcript: entry }, 'after');
  return { checkpoint, transcript: entry };
}

class ActorReplay {
  constructor(readonly reply: ActorReply) {}
}

/** Unwired partial adapter. A dispatch replay acknowledges persistence only; it must never
 * authorize a second provider request, including after an unknown dispatch outcome.
 *
 * This one-way fence checks legacy call IDs under the dispatch write lock. It cannot
 * prevent an older writer from inserting the same ID after this transaction commits.
 * Production use requires reciprocal writer exclusion, not just this check.
 */
export function createStrictActors(
  db: Database.Database,
  validator?: StrictActorValidator,
): StrictActorOperations {
  function run(
    write: Write,
    action: Action,
  ): { checkpoint: ChildCheckpoint; transcript: TranscriptEntry | null } {
    if (!write || !write.lease || !validId(action.callId))
      throw new Error('Invalid strict actor write');
    canonicalJson({ write, action });
    try {
      return withStrictWrite(db, { ...write.lease, ownerPid: process.pid }, (ctx) => {
        if (action.kind === 'dispatch') checkLegacyCallConflicts(db, action.callId);
        return apply(db, ctx, write, action, validator);
      });
    } catch (error) {
      if (error instanceof ActorReplay) return error.reply;
      throw error;
    }
  }

  return {
    dispatchActor(write, actorIndex, callId) {
      return run(write, { kind: 'dispatch', actorIndex, callId }).checkpoint;
    },
    actorSucceeded(write, actorIndex, callId, result, cost, costComplete) {
      return run(write, { kind: 'success', actorIndex, callId, result, cost, costComplete });
    },
    actorFailed(write, actorIndex, callId, error, cost) {
      return run(write, { kind: 'failure', actorIndex, callId, error, cost }).checkpoint;
    },
  };
}
