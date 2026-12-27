import type Database from 'better-sqlite3';
import type { TranscriptEntry } from '../types/engine.js';
import type {
  ActorResult,
  ChildCheckpoint,
  CostRecord,
  RunSnapshot,
  Write,
} from '../types/run-store.js';
import { canonicalJson, canonicalJsonSha256, verifyCanonicalJson } from './strict-integrity.js';
import {
  actorTurn,
  validCost,
  validResult,
  validateRecordedTranscript,
} from './strict-actors-helpers.js';
import { validId } from './strict-actors-view.js';

export type ActorAction =
  | { kind: 'dispatch'; actorIndex: number; callId: string }
  | {
      kind: 'success';
      actorIndex: number;
      callId: string;
      result: ActorResult;
      cost: CostRecord | null;
      costComplete: boolean;
    }
  | { kind: 'failure'; actorIndex: number; callId: string; error: string; cost: CostRecord | null };

export type ActorReply = { checkpoint: ChildCheckpoint; transcript: TranscriptEntry | null };

// Includes every argument, including the original expected revision and lease.
function payload(write: Write, action: ActorAction): unknown {
  if (action.kind === 'dispatch')
    return { write, actorIndex: action.actorIndex, callId: action.callId };
  if (action.kind === 'success')
    return {
      write,
      actorIndex: action.actorIndex,
      callId: action.callId,
      result: action.result,
      cost: action.cost,
      costComplete: action.costComplete,
    };
  return {
    write,
    actorIndex: action.actorIndex,
    callId: action.callId,
    redactedError: action.error,
    knownCost: action.cost,
  };
}

type ReceiptRow = {
  payload_json: string;
  payload_sha256: string;
  checkpoint_json: string;
  checkpoint_sha256: string;
  transcript_json: string;
  transcript_sha256: string;
  cost_timestamp_json: string;
  cost_timestamp_sha256: string;
  cost_event_id: string | null;
  root_id: string;
  generation: number;
  child_id: string;
  actor_index: number;
  turn_ordinal: number;
};

/** Called only after fencing the active lease, before testing the current checkpoint revision. */
export function findActorReceipt(
  db: Database.Database,
  write: Write,
  action: ActorAction,
): ActorReply | null {
  const row = db
    .prepare(
      `SELECT r.payload_json, r.payload_sha256, r.checkpoint_json, r.checkpoint_sha256,
    r.transcript_json, r.transcript_sha256, r.cost_timestamp_json, r.cost_timestamp_sha256, r.cost_event_id, c.root_id, c.generation,
    c.child_id, c.actor_index, c.turn_ordinal FROM strict_call_receipts r
    JOIN strict_calls c ON c.call_id = r.call_id WHERE r.call_id = ? AND r.operation = ?`,
    )
    .get(action.callId, action.kind) as ReceiptRow | undefined;
  if (!row) return null;
  if (
    !verifyCanonicalJson(row.payload_json, row.payload_sha256) ||
    !verifyCanonicalJson(row.checkpoint_json, row.checkpoint_sha256) ||
    !verifyCanonicalJson(row.transcript_json, row.transcript_sha256) ||
    !verifyCanonicalJson(row.cost_timestamp_json, row.cost_timestamp_sha256)
  )
    throw new Error('Invalid strict actor receipt');
  if (
    row.payload_json !== canonicalJson(payload(write, action)) ||
    row.root_id !== write.lease.rootId ||
    row.generation !== write.lease.epoch ||
    row.child_id !== write.childId ||
    row.actor_index !== action.actorIndex ||
    row.cost_event_id !== (action.kind === 'dispatch' ? null : (action.cost?.id ?? null))
  )
    throw new Error('Strict actor receipt conflict');
  const timestamp: unknown = JSON.parse(row.cost_timestamp_json);
  if (
    (row.cost_event_id === null && timestamp !== null) ||
    (row.cost_event_id !== null && !validId(timestamp))
  )
    throw new Error('Invalid receipt cost timestamp');
  const checkpoint = JSON.parse(row.checkpoint_json) as ChildCheckpoint;
  const transcript = JSON.parse(row.transcript_json) as TranscriptEntry | null;
  if (
    !checkpoint ||
    checkpoint.version !== 1 ||
    checkpoint.childId !== write.childId ||
    checkpoint.revision !== write.expectedRevision + 1 ||
    checkpoint.openTurn?.ordinal !== row.turn_ordinal ||
    (action.kind !== 'success' && transcript !== null)
  )
    throw new Error('Invalid strict actor receipt result');
  return { checkpoint, transcript };
}

function related(
  db: Database.Database,
  callId: string,
  kind: ActorAction['kind'],
): { write: Write; action: ActorAction; reply: ActorReply } {
  const row = db
    .prepare(
      'SELECT payload_json, payload_sha256 FROM strict_call_receipts WHERE call_id = ? AND operation = ?',
    )
    .get(callId, kind) as { payload_json: string; payload_sha256: string } | undefined;
  if (!row || !verifyCanonicalJson(row.payload_json, row.payload_sha256))
    throw new Error('Missing or invalid related actor receipt');
  const p = JSON.parse(row.payload_json) as {
    write: Write;
    actorIndex: number;
    callId: string;
    result: ActorResult;
    cost: CostRecord | null;
    costComplete: boolean;
    redactedError: string;
    knownCost: CostRecord | null;
  };
  if (!p || !p.write || !p.write.lease || p.callId !== callId)
    throw new Error('Invalid related actor receipt');
  const action: ActorAction =
    kind === 'dispatch'
      ? { kind, actorIndex: p.actorIndex, callId }
      : kind === 'success'
        ? {
            kind,
            actorIndex: p.actorIndex,
            callId,
            result: p.result,
            cost: p.cost,
            costComplete: p.costComplete,
          }
        : { kind, actorIndex: p.actorIndex, callId, error: p.redactedError, cost: p.knownCost };
  const reply = findActorReceipt(db, p.write, action);
  if (!reply) throw new Error('Missing related actor receipt');
  return { write: p.write, action, reply };
}

function validateRecordedCost(
  db: Database.Database,
  action: Exclude<ActorAction, { kind: 'dispatch' }>,
  reply: ActorReply,
  provider: RunSnapshot['provider'],
): void {
  const cost = action.cost;
  const row = db
    .prepare(
      `SELECT id, run_id, timestamp, provider, model, cost_usd, input_tokens, output_tokens, total_tokens
    FROM cost_events WHERE id = ?`,
    )
    .get(action.callId) as { timestamp: string } | undefined;
  if (cost === null) {
    if (row) throw new Error('Unexpected receipt cost');
  } else {
    if (!cost || cost.id !== action.callId) throw new Error('Invalid receipt cost identity');
    if (!provider) throw new Error('Invalid snapshot provider');
    validCost(cost, reply.checkpoint.childId, provider.provider, provider.model);
    const input = cost.inputTokens ?? null;
    const output = cost.outputTokens ?? null;
    const expected = {
      id: cost.id,
      run_id: cost.runId,
      timestamp: row?.timestamp,
      provider: cost.provider,
      model: cost.model,
      cost_usd: cost.costUsd,
      input_tokens: input,
      output_tokens: output,
      total_tokens: (input ?? 0) + (output ?? 0),
    };
    const receipt = db
      .prepare(
        'SELECT cost_timestamp_json FROM strict_call_receipts WHERE call_id = ? AND operation = ?',
      )
      .get(action.callId, action.kind) as { cost_timestamp_json: string } | undefined;
    if (
      !row ||
      !receipt ||
      receipt.cost_timestamp_json !== canonicalJson(row.timestamp) ||
      !validId(row.timestamp) ||
      (reply.transcript && row.timestamp !== reply.transcript.timestamp) ||
      canonicalJson(row) !== canonicalJson(expected)
    )
      throw new Error('Receipt cost publication mismatch');
  }
}

function validateRecordedResult(
  db: Database.Database,
  action: ActorAction,
  reply: ActorReply,
  provider: RunSnapshot['provider'],
): void {
  const turn = actorTurn(reply.checkpoint, action.actorIndex);
  const actor = turn.actors[action.actorIndex];
  const progress =
    action.kind === 'dispatch'
      ? { state: 'dispatched', callId: action.callId }
      : action.kind === 'success'
        ? {
            state: 'succeeded',
            callId: action.callId,
            result: action.result,
            costComplete: action.costComplete,
          }
        : { state: 'uncertain', callId: action.callId, error: action.error };
  if (canonicalJson(actor.progress) !== canonicalJson(progress))
    throw new Error('Invalid receipt checkpoint progress');
  if (action.kind === 'dispatch') return;
  if (action.kind === 'success') {
    validResult(action.result);
    if (typeof action.costComplete !== 'boolean' || (action.costComplete && action.cost === null))
      throw new Error('Invalid receipt cost');
  } else if (!validId(action.error)) throw new Error('Invalid receipt error');
  validateRecordedCost(db, action, reply, provider);
  validateRecordedTranscript(db, action, reply, turn);
}

/** A settlement is admissible only for a durably acknowledged dispatch with no output yet. */
export function validateDispatchBeforeSettlement(
  db: Database.Database,
  write: Write,
  action: Exclude<ActorAction, { kind: 'dispatch' }>,
  checkpoint: ChildCheckpoint,
  provider: RunSnapshot['provider'],
): void {
  const dispatch = related(db, action.callId, 'dispatch');
  validateRecordedResult(db, dispatch.action, dispatch.reply, provider);
  if (
    dispatch.write.lease.rootId !== write.lease.rootId ||
    dispatch.write.lease.epoch !== write.lease.epoch ||
    dispatch.write.childId !== write.childId ||
    dispatch.action.actorIndex !== action.actorIndex ||
    dispatch.reply.checkpoint.openTurn?.ordinal !== checkpoint.openTurn?.ordinal ||
    dispatch.reply.checkpoint.revision > checkpoint.revision ||
    db
      .prepare("SELECT 1 FROM strict_call_receipts WHERE call_id = ? AND operation != 'dispatch'")
      .get(action.callId) ||
    db.prepare('SELECT 1 FROM cost_events WHERE id = ?').get(action.callId) ||
    db.prepare('SELECT 1 FROM transcripts WHERE id = ?').get(`strict:${action.callId}`)
  )
    throw new Error('Invalid durable dispatch for settlement');
}

/** Verify immutable receipts and their live call/cost/transcript publication, not just the hashes. */
export function validateActorReplay(
  db: Database.Database,
  write: Write,
  action: ActorAction,
  reply: ActorReply,
  provider: RunSnapshot['provider'],
  current: ChildCheckpoint,
): void {
  const call = db.prepare('SELECT state FROM strict_calls WHERE call_id = ?').get(action.callId) as
    { state: string } | undefined;
  if (!call) throw new Error('Missing strict call');
  const dispatch =
    action.kind === 'dispatch' ? { write, action, reply } : related(db, action.callId, 'dispatch');
  validateRecordedResult(db, dispatch.action, dispatch.reply, provider);
  if (call.state === 'dispatched') {
    // A child cannot legitimately advance or retire a turn while its call is unsettled.
    if (
      current.revision !== dispatch.reply.checkpoint.revision ||
      canonicalJson(current) !== canonicalJson(dispatch.reply.checkpoint) ||
      action.kind !== 'dispatch' ||
      db
        .prepare("SELECT 1 FROM strict_call_receipts WHERE call_id = ? AND operation != 'dispatch'")
        .get(action.callId) ||
      db.prepare('SELECT 1 FROM cost_events WHERE id = ?').get(action.callId) ||
      db.prepare('SELECT 1 FROM transcripts WHERE id = ?').get(`strict:${action.callId}`)
    )
      throw new Error('Invalid dispatched call publication');
    return;
  }
  const kind =
    call.state === 'committed' ? 'success' : call.state === 'uncertain' ? 'failure' : null;
  if (!kind || (action.kind !== 'dispatch' && action.kind !== kind))
    throw new Error('Invalid settled call state');
  const settled =
    action.kind === 'dispatch' ? related(db, action.callId, kind) : { write, action, reply };
  if (
    dispatch.write.lease.rootId !== settled.write.lease.rootId ||
    dispatch.write.lease.epoch !== settled.write.lease.epoch ||
    dispatch.write.childId !== settled.write.childId ||
    dispatch.action.actorIndex !== settled.action.actorIndex ||
    dispatch.reply.checkpoint.openTurn?.ordinal !== settled.reply.checkpoint.openTurn?.ordinal ||
    dispatch.reply.checkpoint.revision > settled.write.expectedRevision
  )
    throw new Error('Inconsistent actor receipts');
  if (
    current.revision < settled.reply.checkpoint.revision ||
    (current.revision === settled.reply.checkpoint.revision &&
      canonicalJson(current) !== canonicalJson(settled.reply.checkpoint))
  )
    throw new Error('Current checkpoint precedes settled receipt');
  validateRecordedResult(db, settled.action, settled.reply, provider);
}

/** Publish the exact arguments and results atomically with the operation. */
export function insertActorReceipt(
  db: Database.Database,
  write: Write,
  action: ActorAction,
  reply: ActorReply,
): void {
  const request = payload(write, action);
  const costId = action.kind === 'dispatch' ? null : (action.cost?.id ?? null);
  const costRow =
    costId === null
      ? undefined
      : (db.prepare('SELECT timestamp FROM cost_events WHERE id = ?').get(costId) as
          { timestamp: string } | undefined);
  if (costId !== null && (!costRow || !validId(costRow.timestamp)))
    throw new Error('Missing receipt cost timestamp');
  const costTimestamp = costRow?.timestamp ?? null;
  const expected = {
    call_id: action.callId,
    operation: action.kind,
    payload_json: canonicalJson(request),
    payload_sha256: canonicalJsonSha256(request),
    checkpoint_json: canonicalJson(reply.checkpoint),
    checkpoint_sha256: canonicalJsonSha256(reply.checkpoint),
    transcript_json: canonicalJson(reply.transcript),
    transcript_sha256: canonicalJsonSha256(reply.transcript),
    cost_timestamp_json: canonicalJson(costTimestamp),
    cost_timestamp_sha256: canonicalJsonSha256(costTimestamp),
    cost_event_id: costId,
  };
  const inserted = db
    .prepare(
      `INSERT INTO strict_call_receipts (call_id, operation, payload_json, payload_sha256,
    checkpoint_json, checkpoint_sha256, transcript_json, transcript_sha256, cost_timestamp_json, cost_timestamp_sha256, cost_event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      expected.call_id,
      expected.operation,
      expected.payload_json,
      expected.payload_sha256,
      expected.checkpoint_json,
      expected.checkpoint_sha256,
      expected.transcript_json,
      expected.transcript_sha256,
      expected.cost_timestamp_json,
      expected.cost_timestamp_sha256,
      expected.cost_event_id,
    );
  const row = db
    .prepare(
      `SELECT call_id, operation, payload_json, payload_sha256, checkpoint_json, checkpoint_sha256,
    transcript_json, transcript_sha256, cost_timestamp_json, cost_timestamp_sha256, cost_event_id FROM strict_call_receipts WHERE call_id = ? AND operation = ?`,
    )
    .get(action.callId, action.kind);
  if (inserted.changes !== 1 || canonicalJson(row) !== canonicalJson(expected))
    throw new Error('Receipt insert failed');
}
