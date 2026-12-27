import type Database from 'better-sqlite3';
import type { ChildCheckpoint } from '../types/run-store.js';
import { validStrictV2DispatchBound } from '../types/strict-v2-dispatch.js';
import { canonicalJson, canonicalJsonSha256, decodeCanonicalBlob } from './strict-v2-canonical.js';
import { collectStrictV2RawHistory } from './strict-v2-history.js';
import { checkExperimentalStrictV2GenerationEvidence } from './strict-v2-adapter-evidence.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from './strict-v2-attempt-migration.js';
import { assertStrictV2VersionedSchema } from './strict-v2-versioned-schema.js';

interface StrictV2UncertainActor {
  childId: string;
  turnOrdinal: number;
  actorIndex: number;
  callId: string;
  source: 'dispatch' | 'failure';
}

interface CheckpointRow {
  child_id: string;
  child_revision: number;
  checkpoint_bytes: Buffer;
  checkpoint_sha256: string;
}

type Row = Record<string, unknown>;

function object(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid strict v2 recovery evidence');
  return value as Row;
}

function decode(row: Row, prefix: string): unknown {
  return decodeCanonicalBlob(row[`${prefix}_bytes`], row[`${prefix}_sha256`]);
}

function same(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function expectedProgress(call: Row, receipt: unknown): Row {
  if (call.phase === 'dispatch') {
    const detail = object(receipt);
    if (
      !same(detail, {}) &&
      !(Object.keys(detail).length === 1 && validStrictV2DispatchBound(detail.bound))
    )
      throw new Error('Invalid strict v2 dispatch receipt');
    return { state: 'dispatched', callId: call.call_id };
  }
  const detail = object(receipt);
  if (call.phase === 'failure') {
    if (typeof detail.error !== 'string' || !Object.hasOwn(detail, 'cost'))
      throw new Error('Invalid strict v2 failure receipt');
    return { state: 'uncertain', callId: call.call_id, error: detail.error };
  }
  if (call.phase !== 'success' || detail.complete !== true || !detail.cost)
    throw new Error('Incomplete strict v2 success');
  object(detail.result);
  object(detail.cost);
  return { state: 'succeeded', callId: call.call_id, result: detail.result, costComplete: true };
}

function verifyCallOperation(raw: ReturnType<typeof collectStrictV2RawHistory>, call: Row): void {
  const journal = raw.journal.filter((row) => row.operation_id === call.operation_id);
  const operations = raw.operations.filter((row) => row.operation_id === call.operation_id);
  if (journal.length !== 1 || operations.length !== 1)
    throw new Error('Incomplete strict v2 call evidence');
  const entry = journal[0];
  const operation = operations[0];
  const envelope = object(decode(entry, 'arguments'));
  const child = object(envelope.child);
  const checkpoint = object(child.checkpoint);
  const turn = object(checkpoint.openTurn);
  const actors = turn.actors;
  const actor = Array.isArray(actors) ? object(actors[Number(call.actor_index)]) : null;
  const progress = object(actor?.progress);
  const receipt = decode(call, 'receipt');
  const attempts = raw.attempts.filter(
    (attempt) => attempt.root_id === call.root_id && attempt.generation === call.generation,
  );
  const attempt = attempts[0];
  const expectedArgs = {
    callId: call.call_id,
    phase: call.phase,
    childId: call.child_id,
    turnOrdinal: call.turn_ordinal,
    actorIndex: call.actor_index,
    receipt,
  };
  if (
    attempts.length !== 1 ||
    entry.protocol_version !== 2 ||
    entry.root_id !== call.root_id ||
    entry.generation !== call.generation ||
    entry.child_id !== call.child_id ||
    entry.operation_type !== `call_${call.phase}` ||
    !Number.isSafeInteger(entry.pre_child_revision) ||
    entry.post_child_revision !== Number(entry.pre_child_revision) + 1 ||
    child.id !== call.child_id ||
    child.expectedRevision !== entry.pre_child_revision ||
    checkpoint.childId !== call.child_id ||
    checkpoint.revision !== entry.post_child_revision ||
    entry.checkpoint_sha256 !== canonicalJsonSha256(checkpoint) ||
    turn.ordinal !== call.turn_ordinal ||
    !same(progress, expectedProgress(call, receipt)) ||
    !same(envelope.arguments, expectedArgs) ||
    envelope.operationId !== call.operation_id ||
    envelope.kind !== entry.operation_type ||
    envelope.rootId !== call.root_id ||
    envelope.generation !== call.generation ||
    envelope.workerPid !== attempt.worker_pid ||
    envelope.processIdentity !== attempt.process_identity ||
    envelope.handshakeNonceId !== attempt.handshake_nonce_id ||
    operation.root_id !== call.root_id ||
    operation.generation !== call.generation ||
    operation.kind !== entry.operation_type ||
    !same(decode(operation, 'arguments'), envelope) ||
    decode(operation, 'result') !== null
  )
    throw new Error('Inconsistent strict v2 call evidence');
}

function verifyUncertainActors(
  raw: ReturnType<typeof collectStrictV2RawHistory>,
  calls: Row[],
  generation: number,
  actors: StrictV2UncertainActor[],
): void {
  for (const actor of actors) {
    const matching = calls.filter((call) => call.call_id === actor.callId);
    const dispatch = matching.find((call) => call.phase === 'dispatch');
    const failure = matching.find((call) => call.phase === 'failure');
    if (
      !dispatch ||
      matching.length !== (actor.source === 'failure' ? 2 : 1) ||
      (actor.source === 'failure') !== !!failure ||
      matching.some(
        (call) =>
          call.generation !== generation ||
          call.child_id !== actor.childId ||
          call.turn_ordinal !== actor.turnOrdinal ||
          call.actor_index !== actor.actorIndex,
      )
    )
      throw new Error('Inconsistent strict v2 uncertain call');
    verifyCallOperation(raw, dispatch);
    if (failure) verifyCallOperation(raw, failure);
  }
}

function verifyUncertainty(
  raw: ReturnType<typeof collectStrictV2RawHistory>,
  rootId: string,
  generation: number,
  actors: StrictV2UncertainActor[],
): void {
  const calls = raw.calls.filter((call) => call.root_id === rootId);
  if (raw.calls.length !== calls.length) throw new Error('Cross-owned strict v2 call evidence');
  const expected = new Set(actors.map(({ callId }) => callId));
  if (expected.size !== actors.length) throw new Error('Duplicate uncertain call');
  for (const entry of raw.journal.filter((row) =>
    ['call_dispatch', 'call_success', 'call_failure'].includes(String(row.operation_type)),
  )) {
    if (calls.filter((call) => call.operation_id === entry.operation_id).length !== 1)
      throw new Error('Incomplete strict v2 call evidence');
  }
  verifyUncertainActors(raw, calls, generation, actors);
  for (const call of calls) {
    verifyCallOperation(raw, call);
    if (call.phase !== 'dispatch') {
      const dispatches = calls.filter(
        (other) => other.call_id === call.call_id && other.phase === 'dispatch',
      );
      if (
        dispatches.length !== 1 ||
        (['root_id', 'generation', 'child_id', 'turn_ordinal', 'actor_index'] as const).some(
          (key) => dispatches[0][key] !== call[key],
        ) ||
        raw.journal.findIndex((entry) => entry.operation_id === dispatches[0].operation_id) >=
          raw.journal.findIndex((entry) => entry.operation_id === call.operation_id)
      )
        throw new Error('Inconsistent strict v2 call identity');
    }
    if (
      (call.phase === 'dispatch' &&
        !calls.some((other) => other.call_id === call.call_id && other.phase !== 'dispatch') &&
        !expected.has(String(call.call_id))) ||
      (call.phase === 'failure' && !expected.has(String(call.call_id)))
    )
      throw new Error('Unaccounted strict v2 uncertain call');
  }
}

function verifyJournalContinuity(
  raw: ReturnType<typeof collectStrictV2RawHistory>,
  rootId: string,
  generation: number,
): void {
  const root = raw.roots[0];
  if (
    raw.roots.length !== 1 ||
    root.root_id !== rootId ||
    root.active_generation !== generation ||
    !Number.isSafeInteger(root.root_revision) ||
    root.root_revision !== raw.journal.length ||
    raw.journal.length === 0 ||
    raw.journal.some(
      (entry, index) =>
        entry.root_id !== rootId ||
        !Number.isSafeInteger(entry.generation) ||
        Number(entry.generation) < 1 ||
        Number(entry.generation) > generation ||
        entry.protocol_version !== 2 ||
        entry.root_revision !== index + 1,
    )
  )
    throw new Error('Incomplete strict v2 recovery journal');
}

function verifyOrphanFence(
  raw: ReturnType<typeof collectStrictV2RawHistory>,
  rootId: string,
  generation: number,
): void {
  const attempt = raw.attempts.find(
    (row) => row.root_id === rootId && row.generation === generation,
  );
  const entry = raw.journal.at(-1);
  if (!attempt || !entry) throw new Error('Incomplete strict v2 orphan fence');
  const operationId = `recovery-v2:${canonicalJsonSha256([
    rootId,
    generation,
    Number(entry.root_revision) - 1,
    'drain',
  ])}`;
  const operations = raw.operations.filter((row) => row.operation_id === operationId);
  const envelope = {
    rootId,
    generation,
    workerPid: attempt.worker_pid,
    processIdentity: attempt.process_identity,
    handshakeNonceId: attempt.handshake_nonce_id,
    operationId,
    kind: 'drain',
    arguments: { state: 'orphaned' },
    child: null,
  };
  if (
    attempt.state !== 'orphaned' ||
    typeof attempt.ended_at !== 'string' ||
    !attempt.ended_at ||
    entry.operation_id !== operationId ||
    entry.operation_type !== 'drain' ||
    entry.generation !== generation ||
    entry.created_at !== attempt.ended_at ||
    entry.child_id !== null ||
    entry.pre_child_revision !== null ||
    entry.post_child_revision !== null ||
    entry.checkpoint_sha256 !== null ||
    !same(decode(entry, 'arguments'), envelope) ||
    operations.length !== 1 ||
    operations[0].root_id !== rootId ||
    operations[0].generation !== generation ||
    operations[0].kind !== 'drain' ||
    !same(decode(operations[0], 'arguments'), envelope) ||
    decode(operations[0], 'result') !== null
  )
    throw new Error('Incomplete strict v2 orphan fence');
}

function uncertainActors(row: CheckpointRow): StrictV2UncertainActor[] {
  const cp = decodeCanonicalBlob(row.checkpoint_bytes, row.checkpoint_sha256) as ChildCheckpoint;
  if (
    !cp ||
    cp.version !== 1 ||
    cp.childId !== row.child_id ||
    cp.revision !== row.child_revision ||
    !Number.isSafeInteger(cp.revision) ||
    cp.revision < 1
  )
    throw new Error('Invalid strict v2 recovery checkpoint');
  if (cp.openTurn === null) return [];
  if (
    !cp.openTurn ||
    !Number.isSafeInteger(cp.openTurn.ordinal) ||
    cp.openTurn.ordinal < 0 ||
    !Array.isArray(cp.openTurn.actors)
  )
    throw new Error('Invalid strict v2 recovery checkpoint');
  return cp.openTurn.actors.flatMap(({ progress }, actorIndex) => {
    if (!progress || typeof progress !== 'object') throw new Error('Invalid strict v2 actor');
    if (progress.state === 'pending') return [];
    if (progress.state === 'succeeded') {
      if (progress.costComplete !== true) throw new Error('Incomplete strict v2 success');
      return [];
    }
    if (
      (progress.state !== 'dispatched' && progress.state !== 'uncertain') ||
      typeof progress.callId !== 'string' ||
      !progress.callId ||
      (progress.state === 'uncertain' && typeof progress.error !== 'string')
    )
      throw new Error('Invalid strict v2 actor');
    return [
      {
        childId: row.child_id,
        turnOrdinal: cp.openTurn!.ordinal,
        actorIndex,
        callId: progress.callId,
        source: progress.state === 'dispatched' ? ('dispatch' as const) : ('failure' as const),
      },
    ];
  });
}

/** Diagnostic only: dispatch without settlement remains ambiguous; this never authorizes retry or proves a clean history. */
export function readStrictV2DeadOwnerUncertainty(
  db: Database.Database,
  rootId: string,
): StrictV2UncertainActor[] {
  if (typeof rootId !== 'string' || !rootId || rootId.length > 512 || db.inTransaction)
    throw new Error('Invalid strict v2 recovery read');
  return db
    .transaction(() => {
      try {
        assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS);
      } catch {
        throw new Error('Strict v2 schema unavailable or invalid');
      }
      const attempt = db
        .prepare(
          `SELECT a.generation FROM main.strict_v2_roots r JOIN main.strict_v2_attempts a
       ON a.root_id = r.root_id AND a.generation = r.active_generation
       JOIN main.runs run ON run.id = r.root_id
       WHERE r.root_id = ? AND a.state = 'orphaned' AND run.status = 'running'`,
        )
        .get(rootId) as { generation: number } | undefined;
      if (!attempt) throw new Error('Strict v2 orphan unavailable');
      const rows = db
        .prepare(
          `SELECT child_id, child_revision, checkpoint_bytes, checkpoint_sha256
       FROM main.strict_v2_checkpoints WHERE root_id = ? ORDER BY child_id`,
        )
        .all(rootId) as CheckpointRow[];
      const actors = rows.flatMap(uncertainActors);
      const raw = collectStrictV2RawHistory(db, rootId);
      const childRuns = raw.runs.filter((run) => run.parent_run_id === rootId);
      const childIds = new Set(childRuns.map((run) => run.id));
      if (
        raw.roots.length !== 1 ||
        raw.attempts.length !== attempt.generation ||
        raw.checkpoints.length !== rows.length ||
        childIds.size !== childRuns.length ||
        rows.length !== childIds.size ||
        rows.some((row) => !childIds.has(row.child_id))
      )
        throw new Error('Incomplete strict v2 recovery family');
      verifyJournalContinuity(raw, rootId, attempt.generation);
      verifyOrphanFence(raw, rootId, attempt.generation);
      if (attempt.generation > 1) checkExperimentalStrictV2GenerationEvidence(raw, rootId);
      for (const row of rows) {
        const changes = raw.journal.filter((entry) => entry.child_id === row.child_id);
        const last = changes.at(-1);
        if (
          (last &&
            (last.post_child_revision !== row.child_revision ||
              last.checkpoint_sha256 !== row.checkpoint_sha256)) ||
          (!last && row.child_revision !== 1)
        )
          throw new Error('Inconsistent strict v2 recovery checkpoint');
      }
      verifyUncertainty(raw, rootId, attempt.generation, actors);
      return actors;
    })
    .deferred();
}
