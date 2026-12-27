import type Database from 'better-sqlite3';
import { canonicalJson, canonicalJsonSha256 } from './strict-v2-canonical.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';

interface InterruptionLease {
  rootId: string;
  generation: number;
  workerPid: number;
  processIdentity: string;
  handshakeNonceId: string;
}

/** Journal the clean interruption in the same transaction that releases its reservation. */
export function appendStrictV2SettlementInterruption(
  db: Database.Database,
  lease: InterruptionLease,
  createdAt: string,
): void {
  assertStrictV2Transaction(db);
  const operationId = `error-v2:${canonicalJsonSha256([lease.rootId, lease.generation])}`;
  const envelope = {
    ...lease,
    operationId,
    kind: 'error',
    arguments: {},
    child: null,
  };
  const bytes = Buffer.from(canonicalJson(envelope));
  const hash = canonicalJsonSha256(envelope);
  const revision = db
    .prepare(
      `UPDATE main.strict_v2_roots SET root_revision = root_revision + 1
       WHERE root_id = ? AND active_generation = ? AND root_revision < ?
       RETURNING root_revision`,
    )
    .get(lease.rootId, lease.generation, Number.MAX_SAFE_INTEGER) as
    { root_revision: number } | undefined;
  if (!revision) throw new Error('Strict v2 interruption revision conflict');
  db.prepare(
    `INSERT INTO main.strict_v2_journal
       (root_id, root_revision, protocol_version, operation_id, operation_type, generation,
        arguments_bytes, arguments_sha256, created_at)
       VALUES (?, ?, 2, ?, 'error', ?, ?, ?, ?)`,
  ).run(
    lease.rootId,
    revision.root_revision,
    operationId,
    lease.generation,
    bytes,
    hash,
    createdAt,
  );
  db.prepare(
    `INSERT INTO main.strict_v2_operation_receipts
       (operation_id, root_id, generation, kind, arguments_bytes, arguments_sha256,
        result_bytes, result_sha256) VALUES (?, ?, ?, 'error', ?, ?, ?, ?)`,
  ).run(
    operationId,
    lease.rootId,
    lease.generation,
    bytes,
    hash,
    Buffer.from(canonicalJson(null)),
    canonicalJsonSha256(null),
  );
}
