import type Database from 'better-sqlite3';
import { ownerPidIsProvablyDead } from './process-liveness.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from './strict-v2-attempt-migration.js';
import { assertStrictV2VersionedSchema } from './strict-v2-versioned-schema.js';
import { assertStrictV2Transaction, strictV2Write } from './strict-v2-connection.js';
import { canonicalJsonSha256 } from './strict-v2-canonical.js';
import { insertStrictV2RootEvent, STRICT_V2_RECOVERY_PREFIX } from './strict-v2-root-event.js';

interface StrictV2DeadOwnerObservation {
  rootId: string;
  generation: number;
  rootRevision: number;
  workerPid: number;
  processIdentity: string;
  handshakeNonceId: string;
  state: 'active' | 'draining';
  startedAt: string;
  heartbeatAt: string | null;
}

function validText(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value
  );
}

function validObservation(value: StrictV2DeadOwnerObservation): boolean {
  return (
    !!value &&
    validText(value.rootId) &&
    Number.isSafeInteger(value.generation) &&
    value.generation > 0 &&
    Number.isSafeInteger(value.rootRevision) &&
    value.rootRevision > 0 &&
    Number.isSafeInteger(value.workerPid) &&
    value.workerPid > 0 &&
    validText(value.processIdentity) &&
    validText(value.handshakeNonceId) &&
    validText(value.startedAt) &&
    (value.heartbeatAt === null || validText(value.heartbeatAt)) &&
    (value.state === 'active' || value.state === 'draining')
  );
}

function schemaIsComplete(db: Database.Database): boolean {
  try {
    assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS);
    return true;
  } catch {
    return false;
  }
}

function readObservation(
  db: Database.Database,
  rootId: string,
): StrictV2DeadOwnerObservation | null {
  const row = db
    .prepare(
      `SELECT r.root_id AS rootId, r.active_generation AS generation, r.root_revision AS rootRevision,
      a.worker_pid AS workerPid, a.process_identity AS processIdentity,
      a.handshake_nonce_id AS handshakeNonceId, a.state, a.started_at AS startedAt,
      run.heartbeat_at AS heartbeatAt
    FROM main.strict_v2_roots r JOIN main.strict_v2_attempts a
      ON a.root_id = r.root_id AND a.generation = r.active_generation
    JOIN main.runs run ON run.id = r.root_id
    WHERE r.root_id = ? AND run.parent_run_id IS NULL AND run.status = 'running'
      AND run.owner_pid = a.worker_pid AND a.state IN ('active', 'draining') AND a.ended_at IS NULL`,
    )
    .get(rootId) as StrictV2DeadOwnerObservation | undefined;
  return row && validObservation(row) ? row : null;
}

export function observeStrictV2DeadOwner(
  db: Database.Database,
  rootId: string,
): StrictV2DeadOwnerObservation | null {
  if (!validText(rootId) || db.inTransaction) return null;
  return db
    .transaction(() => (schemaIsComplete(db) ? readObservation(db, rootId) : null))
    .deferred();
}

function appendOrphanEvidence(
  db: Database.Database,
  observed: StrictV2DeadOwnerObservation,
  endedAt: string,
): void {
  const kind = 'drain';
  const operationId = `${STRICT_V2_RECOVERY_PREFIX}${canonicalJsonSha256([
    observed.rootId,
    observed.generation,
    observed.rootRevision,
    kind,
  ])}`;
  const envelope = {
    rootId: observed.rootId,
    generation: observed.generation,
    workerPid: observed.workerPid,
    processIdentity: observed.processIdentity,
    handshakeNonceId: observed.handshakeNonceId,
    operationId,
    kind,
    arguments: { state: 'orphaned' },
    child: null,
  };
  insertStrictV2RootEvent(db, observed.rootRevision + 1, envelope, endedAt);
}

function fenceAttempt(
  db: Database.Database,
  observed: StrictV2DeadOwnerObservation,
  endedAt: string,
): void {
  const attempt = db
    .prepare(
      `UPDATE main.strict_v2_attempts SET state = 'orphaned', ended_at = ?
         WHERE root_id = ? AND generation = ? AND worker_pid = ? AND process_identity = ?
           AND handshake_nonce_id = ? AND state = ? AND ended_at IS NULL`,
    )
    .run(
      endedAt,
      observed.rootId,
      observed.generation,
      observed.workerPid,
      observed.processIdentity,
      observed.handshakeNonceId,
      observed.state,
    );
  const root = db
    .prepare(
      `UPDATE main.strict_v2_roots SET root_revision = ?
         WHERE root_id = ? AND root_revision = ? AND active_generation = ?`,
    )
    .run(observed.rootRevision + 1, observed.rootId, observed.rootRevision, observed.generation);
  if (attempt.changes !== 1 || root.changes !== 1) throw new Error('Strict v2 recovery conflict');
}

function writeFence(db: Database.Database, observed: StrictV2DeadOwnerObservation): void {
  const endedAt = new Date().toISOString();
  appendOrphanEvidence(db, observed, endedAt);
  fenceAttempt(db, observed, endedAt);
}

/** Fence only: the running root and its full budget reservation remain in place. */
export function recoverStrictV2DeadOwner(
  db: Database.Database,
  observed: StrictV2DeadOwnerObservation,
): boolean {
  if (
    !validObservation(observed) ||
    observed.workerPid === process.pid ||
    observed.rootRevision >= Number.MAX_SAFE_INTEGER ||
    db.inTransaction ||
    db.pragma('foreign_keys', { simple: true }) !== 1 ||
    db.pragma('recursive_triggers', { simple: true }) !== 1 ||
    db.pragma('synchronous', { simple: true }) !== 2 ||
    !['wal', 'delete', 'truncate', 'persist'].includes(
      String(db.pragma('main.journal_mode', { simple: true })).toLowerCase(),
    )
  )
    return false;
  return strictV2Write(db, () => {
    if (!schemaIsComplete(db)) return false;
    const current = readObservation(db, observed.rootId);
    if (
      !current ||
      current.rootId !== observed.rootId ||
      current.generation !== observed.generation ||
      current.rootRevision !== observed.rootRevision ||
      current.workerPid !== observed.workerPid ||
      current.processIdentity !== observed.processIdentity ||
      current.handshakeNonceId !== observed.handshakeNonceId ||
      current.state !== observed.state ||
      current.startedAt !== observed.startedAt ||
      current.heartbeatAt !== observed.heartbeatAt
    )
      return false;
    if (!ownerPidIsProvablyDead(observed.workerPid)) return false;
    writeFence(db, observed);
    return true;
  });
}

/**
 * The same fence inside a transaction the caller owns, for a caller that ends the run with it.
 * Returns false when the active attempt is not a running one whose worker is provably dead.
 */
export function fenceStrictV2DeadOwnerInTransaction(
  db: Database.Database,
  rootId: string,
): boolean {
  assertStrictV2Transaction(db);
  const current = readObservation(db, rootId);
  if (!current || current.rootRevision >= Number.MAX_SAFE_INTEGER) return false;
  if (!ownerPidIsProvablyDead(current.workerPid)) return false;
  writeFence(db, current);
  return true;
}
