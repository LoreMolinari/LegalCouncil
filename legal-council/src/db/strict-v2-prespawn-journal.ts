import type Database from 'better-sqlite3';
import { canonicalJson, canonicalJsonSha256 } from './strict-v2-canonical.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';

interface PrespawnEvent {
  rootId: string;
  generation: number;
  handshakeNonceId: string;
  operationId: string;
  kind: 'resume_admitted' | 'resume_abandoned';
  arguments: unknown;
  createdAt: string;
}

function currentRevision(db: Database.Database, event: PrespawnEvent): number {
  if (
    !event.rootId ||
    !event.handshakeNonceId ||
    !event.operationId ||
    !event.createdAt ||
    !Number.isSafeInteger(event.generation) ||
    event.generation < 2
  )
    throw new Error('Invalid strict v2 pre-spawn event');
  const expectedState = event.kind === 'resume_admitted' ? 'unbound' : 'abandoned';
  const root = db
    .prepare(
      `SELECT root.root_revision FROM main.strict_v2_roots root
       JOIN main.strict_v2_attempts attempt ON attempt.root_id = root.root_id
         AND attempt.generation = root.active_generation
       WHERE root.root_id = ? AND root.active_generation = ? AND attempt.state = ?
         AND attempt.worker_pid IS NULL AND attempt.process_identity IS NULL
         AND attempt.handshake_nonce_id = ?`,
    )
    .get(event.rootId, event.generation, expectedState, event.handshakeNonceId) as
    { root_revision: number } | undefined;
  if (
    !root ||
    !Number.isSafeInteger(root.root_revision) ||
    root.root_revision >= Number.MAX_SAFE_INTEGER
  )
    throw new Error('Strict v2 pre-spawn attempt unavailable');
  return root.root_revision;
}

export function appendStrictV2PrespawnEvent(db: Database.Database, event: PrespawnEvent): void {
  assertStrictV2Transaction(db);
  const priorRevision = currentRevision(db, event);
  const envelope = {
    rootId: event.rootId,
    generation: event.generation,
    workerPid: null,
    processIdentity: null,
    handshakeNonceId: event.handshakeNonceId,
    operationId: event.operationId,
    kind: event.kind,
    arguments: event.arguments,
    child: null,
  };
  const bytes = Buffer.from(canonicalJson(envelope));
  const hash = canonicalJsonSha256(envelope);
  const revision = priorRevision + 1;
  db.prepare(
    `INSERT INTO main.strict_v2_journal
      (root_id, root_revision, protocol_version, operation_id, operation_type, generation,
       child_id, pre_child_revision, post_child_revision, arguments_bytes, arguments_sha256,
       checkpoint_sha256, created_at)
     VALUES (?, ?, 2, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL, ?)`,
  ).run(
    event.rootId,
    revision,
    event.operationId,
    event.kind,
    event.generation,
    bytes,
    hash,
    event.createdAt,
  );
  db.prepare(
    `INSERT INTO main.strict_v2_operation_receipts
      (operation_id, root_id, generation, kind, arguments_bytes, arguments_sha256,
       result_bytes, result_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.operationId,
    event.rootId,
    event.generation,
    event.kind,
    bytes,
    hash,
    Buffer.from(canonicalJson(null)),
    canonicalJsonSha256(null),
  );
  const changed = db
    .prepare(
      `UPDATE main.strict_v2_roots SET root_revision = ?
       WHERE root_id = ? AND active_generation = ? AND root_revision = ?`,
    )
    .run(revision, event.rootId, event.generation, priorRevision);
  if (changed.changes !== 1) throw new Error('Strict v2 root revision conflict');
}
