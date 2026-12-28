/** Root-level journal events written after the worker is gone: recovery fences and releases. */

import type Database from 'better-sqlite3';
import { canonicalJson, canonicalJsonSha256 } from './strict-v2-canonical.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';

/** Starts the operation id of the event that crash recovery appends for a dead worker. */
export const STRICT_V2_RECOVERY_PREFIX = 'recovery-v2:';
const RELEASE_KIND = 'reservation_release';

interface RootEventEnvelope {
  rootId: string;
  generation: number;
  workerPid: number | null;
  processIdentity: string | null;
  handshakeNonceId: string;
  operationId: string;
  kind: string;
  arguments: unknown;
  child: null;
}

/** Append the event and its receipt. The caller moves the root to `revision` itself. */
export function insertStrictV2RootEvent(
  db: Database.Database,
  revision: number,
  envelope: RootEventEnvelope,
  createdAt: string,
): void {
  const { rootId, generation, operationId, kind } = envelope;
  const bytes = Buffer.from(canonicalJson(envelope));
  const hash = canonicalJsonSha256(envelope);
  db.prepare(
    `INSERT INTO main.strict_v2_journal (root_id, root_revision, protocol_version,
       operation_id, operation_type, generation, arguments_bytes, arguments_sha256, created_at)
     VALUES (?, ?, 2, ?, ?, ?, ?, ?, ?)`,
  ).run(rootId, revision, operationId, kind, generation, bytes, hash, createdAt);
  db.prepare(
    `INSERT INTO main.strict_v2_operation_receipts (operation_id, root_id, generation,
       kind, arguments_bytes, arguments_sha256, result_bytes, result_sha256)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    operationId,
    rootId,
    generation,
    kind,
    bytes,
    hash,
    Buffer.from(canonicalJson(null)),
    canonicalJsonSha256(null),
  );
}

interface EndedAttempt {
  worker_pid: number | null;
  process_identity: string | null;
  handshake_nonce_id: string;
}

/**
 * Record in the append-only journal that the user released this reservation. Resume and
 * settlement refuse a root that has this event, whatever its status says.
 */
export function appendStrictV2Release(
  db: Database.Database,
  rootId: string,
  amounts: { capUsd: number; recordedSpendUsd: number; conservativeChargeUsd: number },
  createdAt: string,
): void {
  assertStrictV2Transaction(db);
  const root = db
    .prepare(
      `UPDATE main.strict_v2_roots SET root_revision = root_revision + 1
       WHERE root_id = ? AND root_revision < ? RETURNING root_revision, active_generation`,
    )
    .get(rootId, Number.MAX_SAFE_INTEGER) as
    { root_revision: number; active_generation: number } | undefined;
  const attempt = db
    .prepare(
      `SELECT worker_pid, process_identity, handshake_nonce_id FROM main.strict_v2_attempts
       WHERE root_id = ? AND generation = ? AND state IN ('drained', 'orphaned', 'abandoned')`,
    )
    .get(rootId, root?.active_generation) as EndedAttempt | undefined;
  if (!root || !attempt) throw new Error('Strict v2 release requires an ended attempt');
  insertStrictV2RootEvent(
    db,
    root.root_revision,
    {
      rootId,
      generation: root.active_generation,
      workerPid: attempt.worker_pid,
      processIdentity: attempt.process_identity,
      handshakeNonceId: attempt.handshake_nonce_id,
      operationId: `release-v2:${canonicalJsonSha256(rootId)}`,
      kind: RELEASE_KIND,
      arguments: amounts,
      child: null,
    },
    createdAt,
  );
}

export function strictV2ReservationReleased(db: Database.Database, rootId: string): boolean {
  return !!db
    .prepare('SELECT 1 FROM main.strict_v2_journal WHERE root_id = ? AND operation_type = ?')
    .get(rootId, RELEASE_KIND);
}
