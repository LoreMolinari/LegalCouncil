import type Database from 'better-sqlite3';
import type { TranscriptEntry } from '../types/engine.js';
import type { CostRecord } from '../types/run-store.js';
import { canonicalJson, canonicalJsonSha256, decodeCanonicalBlob } from './strict-v2-canonical.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';

/** The payload still needs semantic cost, transcript and provider validation by the coordinator. */
export interface StrictV2CallReceipt {
  callId: string;
  phase: 'dispatch' | 'success' | 'failure';
  operationId: string;
  rootId: string;
  generation: number;
  childId: string;
  turnOrdinal: number;
  actorIndex: number;
  receipt: unknown;
}
interface CallRow {
  operation_id: string;
  root_id: string;
  generation: number;
  child_id: string;
  turn_ordinal: number;
  actor_index: number;
  receipt_bytes: Buffer;
  receipt_sha256: string;
}
function decoded(bytes: Buffer, hash: string): unknown {
  return decodeCanonicalBlob(bytes, hash);
}
function validId(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}
function validate(call: StrictV2CallReceipt): void {
  if (
    !call ||
    !validId(call.callId) ||
    !validId(call.operationId) ||
    !validId(call.rootId) ||
    !validId(call.childId) ||
    !['dispatch', 'success', 'failure'].includes(call.phase) ||
    !Number.isSafeInteger(call.generation) ||
    call.generation <= 0 ||
    !Number.isSafeInteger(call.turnOrdinal) ||
    call.turnOrdinal < 0 ||
    !Number.isSafeInteger(call.actorIndex) ||
    call.actorIndex < 0
  )
    throw new Error('Invalid strict v2 call receipt');
}
function rowFor(db: Database.Database, callId: string, phase: string): CallRow | undefined {
  return db
    .prepare(
      `SELECT operation_id, root_id, generation, child_id, turn_ordinal, actor_index, receipt_bytes, receipt_sha256
    FROM strict_v2_call_receipts WHERE call_id = ? AND phase = ?`,
    )
    .get(callId, phase) as CallRow | undefined;
}
function sameIdentity(row: CallRow, call: StrictV2CallReceipt): boolean {
  return (
    row.root_id === call.rootId &&
    row.generation === call.generation &&
    row.child_id === call.childId &&
    row.turn_ordinal === call.turnOrdinal &&
    row.actor_index === call.actorIndex
  );
}

type CallOwner = { workerPid: unknown; processIdentity: unknown; handshakeNonceId: unknown };
type OperationRow = {
  root_id: string;
  generation: number;
  kind: string;
  arguments_bytes: Buffer;
  arguments_sha256: string;
  result_bytes: Buffer;
  result_sha256: string;
  protocol_version: number;
  journal_root_id: string;
  journal_generation: number;
  operation_type: string;
  journal_arguments_bytes: Buffer;
  journal_arguments_sha256: string;
};

function readOperation(db: Database.Database, operationId: string): OperationRow | undefined {
  return db
    .prepare(
      `SELECT r.root_id, r.generation, r.kind, r.arguments_bytes, r.arguments_sha256,
    r.result_bytes, r.result_sha256, j.protocol_version,
    j.root_id AS journal_root_id, j.generation AS journal_generation, j.operation_type,
    j.arguments_bytes AS journal_arguments_bytes, j.arguments_sha256 AS journal_arguments_sha256
    FROM strict_v2_operation_receipts r JOIN strict_v2_journal j ON j.operation_id = r.operation_id
    WHERE r.operation_id = ?`,
    )
    .get(operationId) as OperationRow | undefined;
}

function verifyOperation(db: Database.Database, call: StrictV2CallReceipt): CallOwner {
  const operation = readOperation(db, call.operationId);
  if (
    !operation ||
    operation.root_id !== call.rootId ||
    operation.generation !== call.generation ||
    operation.kind !== `call_${call.phase}` ||
    operation.protocol_version !== 2 ||
    operation.journal_root_id !== operation.root_id ||
    operation.journal_generation !== operation.generation ||
    operation.operation_type !== operation.kind
  )
    throw new Error('Missing strict v2 call operation');
  const envelope = decoded(operation.arguments_bytes, operation.arguments_sha256) as {
    arguments?: unknown;
    rootId: unknown;
    generation: unknown;
    operationId: unknown;
    kind: unknown;
    workerPid: unknown;
    processIdentity: unknown;
    handshakeNonceId: unknown;
  };
  const expected = {
    callId: call.callId,
    phase: call.phase,
    childId: call.childId,
    turnOrdinal: call.turnOrdinal,
    actorIndex: call.actorIndex,
    receipt: call.receipt,
  };
  decoded(operation.result_bytes, operation.result_sha256);
  if (
    !envelope ||
    envelope.rootId !== call.rootId ||
    envelope.generation !== call.generation ||
    envelope.operationId !== call.operationId ||
    envelope.kind !== `call_${call.phase}` ||
    canonicalJson(envelope) !==
      canonicalJson(
        decoded(operation.journal_arguments_bytes, operation.journal_arguments_sha256),
      ) ||
    canonicalJson(envelope.arguments) !== canonicalJson(expected)
  )
    throw new Error('Strict v2 call operation conflict');
  const attempt = db
    .prepare(
      `SELECT 1 FROM strict_v2_attempts WHERE root_id = ? AND generation = ?
    AND worker_pid = ? AND process_identity = ? AND handshake_nonce_id = ?`,
    )
    .get(
      call.rootId,
      call.generation,
      envelope.workerPid,
      envelope.processIdentity,
      envelope.handshakeNonceId,
    );
  if (!attempt) throw new Error('Strict v2 call operation owner conflict');
  return envelope;
}

function verifyCurrentLease(
  db: Database.Database,
  call: StrictV2CallReceipt,
  owner: CallOwner,
): void {
  if (owner.workerPid !== process.pid) throw new Error('Strict v2 call lease unavailable');
  const lease = db
    .prepare(
      `SELECT 1 FROM strict_v2_roots r JOIN strict_v2_attempts a
    ON a.root_id = r.root_id AND a.generation = r.active_generation
    WHERE r.root_id = ? AND a.generation = ? AND a.state = 'active'
      AND a.worker_pid = ? AND a.process_identity = ? AND a.handshake_nonce_id = ?`,
    )
    .get(
      call.rootId,
      call.generation,
      owner.workerPid,
      owner.processIdentity,
      owner.handshakeNonceId,
    );
  if (!lease) throw new Error('Strict v2 call lease unavailable');
}

/**
 * Append inside the same strictV2Write as the journal, checkpoint and all publications. Dispatch
 * persistence never grants permission to send again. A settlement must match a durable dispatch.
 * This is not yet wired to the worker and does not prove the payload is complete or non-secret.
 */
export function recordStrictV2Call(db: Database.Database, call: StrictV2CallReceipt): void {
  assertStrictV2Transaction(db);
  validate(call);
  // A repeated receipt is not self-authenticating: recheck its operation and dispatch too.
  const owner = verifyOperation(db, call);
  if (call.phase !== 'dispatch') {
    const dispatch = rowFor(db, call.callId, 'dispatch');
    if (!dispatch || !sameIdentity(dispatch, call))
      throw new Error('Missing matching strict v2 dispatch');
    const dispatchOwner = verifyOperation(db, {
      ...call,
      phase: 'dispatch',
      operationId: dispatch.operation_id,
      receipt: decoded(dispatch.receipt_bytes, dispatch.receipt_sha256),
    });
    if (
      owner.workerPid !== dispatchOwner.workerPid ||
      owner.processIdentity !== dispatchOwner.processIdentity ||
      owner.handshakeNonceId !== dispatchOwner.handshakeNonceId
    )
      throw new Error('Strict v2 call owner conflict');
  }
  const previous = rowFor(db, call.callId, call.phase);
  if (previous) {
    if (
      !sameIdentity(previous, call) ||
      previous.operation_id !== call.operationId ||
      canonicalJson(decoded(previous.receipt_bytes, previous.receipt_sha256)) !==
        canonicalJson(call.receipt)
    )
      throw new Error('Strict v2 call receipt conflict');
    return;
  }
  verifyCurrentLease(db, call, owner);
  if (
    call.phase === 'dispatch' &&
    db.prepare('SELECT 1 FROM cost_events WHERE id = ?').get(call.callId)
  )
    throw new Error('Strict v2 call ID conflicts with cost event');
  db.prepare(
    `INSERT INTO strict_v2_call_receipts (call_id, phase, operation_id, root_id, generation, child_id,
    turn_ordinal, actor_index, receipt_bytes, receipt_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    call.callId,
    call.phase,
    call.operationId,
    call.rootId,
    call.generation,
    call.childId,
    call.turnOrdinal,
    call.actorIndex,
    Buffer.from(canonicalJson(call.receipt)),
    canonicalJsonSha256(call.receipt),
  );
}

function publishSettlementCost(
  db: Database.Database,
  callId: string,
  childId: string,
  cost: CostRecord,
  timestamp: string,
): void {
  if (
    cost.id !== callId ||
    cost.runId !== childId ||
    !cost.provider ||
    !cost.model ||
    !Number.isFinite(cost.costUsd) ||
    cost.costUsd < 0 ||
    [cost.inputTokens, cost.outputTokens].some(
      (n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0),
    )
  )
    throw new Error('Invalid strict v2 settlement cost');
  const input = cost.inputTokens ?? null;
  const output = cost.outputTokens ?? null;
  db.prepare(
    `INSERT INTO cost_events
      (id, run_id, timestamp, provider, model, cost_usd, input_tokens, output_tokens, total_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    cost.id,
    cost.runId,
    timestamp,
    cost.provider,
    cost.model,
    cost.costUsd,
    input,
    output,
    input === null || output === null ? null : input + output,
  );
}

function publishSettlementTranscript(
  db: Database.Database,
  callId: string,
  childId: string,
  transcript: TranscriptEntry,
  timestamp: string,
): void {
  if (
    transcript.run_id !== childId ||
    transcript.id !== `strict:${callId}` ||
    transcript.timestamp !== timestamp
  )
    throw new Error('Invalid strict v2 settlement transcript');
  db.prepare(
    `INSERT INTO transcripts
      (id, run_id, sequence_number, actor, act_type, content, is_ai_generated, phase_id, turn_act, timestamp, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    transcript.id,
    transcript.run_id,
    transcript.sequence_number,
    transcript.actor,
    transcript.act_type,
    transcript.content,
    transcript.is_ai_generated ? 1 : 0,
    transcript.phase_id,
    transcript.turn_act,
    timestamp,
    timestamp,
  );
}

/** Publish optional cost and visible transcript inside the enclosing strict transaction. */
export function publishStrictV2Settlement(
  db: Database.Database,
  callId: string,
  childId: string,
  cost: CostRecord | null,
  transcript: TranscriptEntry | null,
  timestamp: string,
): void {
  assertStrictV2Transaction(db);
  if (cost) publishSettlementCost(db, callId, childId, cost, timestamp);
  if (transcript) publishSettlementTranscript(db, callId, childId, transcript, timestamp);
}
