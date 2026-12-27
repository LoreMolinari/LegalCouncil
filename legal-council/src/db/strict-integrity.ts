import type Database from 'better-sqlite3';
import { verifyCanonicalJson } from './strict-integrity-json.js';
import { hasStrictV2RecoveryRecords } from './strict-v2-legacy-isolation.js';

export {
  canonicalJson,
  canonicalJsonSha256,
  verifyCanonicalJson,
} from './strict-integrity-json.js';

/** The observed owner must be known by the caller; an epoch alone is not an owner identity. */
export interface StrictLeaseFence {
  rootId: string;
  epoch: number;
  ownerPid: number;
}

export interface StrictChildFence {
  childId: string;
  expectedRevision: number;
}

export interface StrictWriteContext {
  /** Verify parentage, revision, canonical payload, hash and payload identity in this transaction. */
  fenceChild(child: StrictChildFence): unknown;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function id(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.trim() === value && !value.includes('\0')
  );
}

/** Check each writing connection without changing its configuration. */
export function assertStrictWritePragmas(db: Database.Database): void {
  if (db.pragma('foreign_keys', { simple: true }) !== 1)
    throw new Error('Strict write requires foreign_keys ON');
  if (db.pragma('synchronous', { simple: true }) !== 2)
    throw new Error('Strict write requires synchronous FULL');
}

type RootRow = { protocol_revision: unknown; owner_pid: unknown; case_id: unknown };
function activeLease(db: Database.Database, lease: StrictLeaseFence): number {
  const row = db
    .prepare(
      `SELECT s.protocol_revision, r.owner_pid, r.case_id
    FROM strict_runs s JOIN runs r ON r.id = s.root_id
    JOIN strict_attempts a ON a.root_id = s.root_id
    WHERE s.root_id = ? AND a.generation = ? AND a.state = 'active'
      AND a.ended_at IS NULL AND r.parent_run_id IS NULL AND r.status = 'running'
      AND r.owner_pid = a.owner_pid AND a.owner_pid = ? AND s.protocol_version = 1`,
    )
    .get(lease.rootId, lease.epoch, lease.ownerPid) as RootRow | undefined;
  if (
    !row ||
    !positiveInteger(row.owner_pid) ||
    row.owner_pid !== lease.ownerPid ||
    typeof row.case_id !== 'string' ||
    typeof row.protocol_revision !== 'number' ||
    !Number.isSafeInteger(row.protocol_revision) ||
    row.protocol_revision < 0 ||
    row.protocol_revision >= Number.MAX_SAFE_INTEGER
  )
    throw new Error('Invalid or stale strict lease');
  return row.protocol_revision;
}

type ChildRow = {
  revision: unknown;
  protocol_version: unknown;
  checkpoint_json: unknown;
  checkpoint_sha256: unknown;
};
function childFence(db: Database.Database, rootId: string, child: StrictChildFence): unknown {
  if (
    !child ||
    !id(child.childId) ||
    child.childId === rootId ||
    !positiveInteger(child.expectedRevision)
  ) {
    throw new Error('Invalid strict child fence');
  }
  const row = db
    .prepare(
      `SELECT c.revision, c.protocol_version, c.checkpoint_json, c.checkpoint_sha256
    FROM strict_checkpoints c JOIN runs child ON child.id = c.child_id
    JOIN runs root ON root.id = c.root_id
    WHERE c.child_id = ? AND c.root_id = ? AND child.parent_run_id = root.id
      AND child.case_id = root.case_id AND root.parent_run_id IS NULL`,
    )
    .get(child.childId, rootId) as ChildRow | undefined;
  if (
    !row ||
    row.protocol_version !== 1 ||
    row.revision !== child.expectedRevision ||
    !verifyCanonicalJson(row.checkpoint_json, row.checkpoint_sha256) ||
    typeof row.checkpoint_json !== 'string'
  ) {
    throw new Error('Invalid or stale strict checkpoint');
  }
  const payload: unknown = JSON.parse(row.checkpoint_json);
  if (
    payload === null ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    !('version' in payload) ||
    payload.version !== 1 ||
    !('childId' in payload) ||
    payload.childId !== child.childId ||
    !('revision' in payload) ||
    payload.revision !== child.expectedRevision
  ) {
    throw new Error('Strict checkpoint identity mismatch');
  }
  return payload;
}

/**
 * Own the entire BEGIN IMMEDIATE/commit boundary. Existing transactions (including savepoints
 * and deferred transactions) are rejected; SQLite cannot reliably identify their start mode.
 * `write` is trusted synchronous DB code: it must not issue transaction control, alter pragmas,
 * retain the context, or perform external side effects. A throw rolls back all database changes.
 * The fence does not prove process liveness or prevent external provider calls by a stale worker.
 */
export function withStrictWrite<T>(
  db: Database.Database,
  lease: StrictLeaseFence,
  write: (context: StrictWriteContext) => T,
): T {
  if (db.inTransaction) throw new Error('Strict write cannot nest in an existing transaction');
  assertStrictWritePragmas(db);
  if (
    !lease ||
    !id(lease.rootId) ||
    !positiveInteger(lease.epoch) ||
    !positiveInteger(lease.ownerPid)
  ) {
    throw new Error('Invalid strict lease');
  }
  const observed = { rootId: lease.rootId, epoch: lease.epoch, ownerPid: lease.ownerPid };
  return db
    .transaction(() => {
      assertStrictWritePragmas(db);
      if (hasStrictV2RecoveryRecords(db, observed.rootId))
        throw new Error('Prototype write refused: strict v2 records exist');
      const revision = activeLease(db, observed);
      let open = true;
      try {
        const result = write({
          fenceChild(child) {
            if (!open || !db.inTransaction) throw new Error('Strict write context expired');
            return childFence(db, observed.rootId, child);
          },
        });
        if (
          result !== null &&
          (typeof result === 'object' || typeof result === 'function') &&
          'then' in result
        )
          throw new Error('Strict write callback must be synchronous');
        if (!db.inTransaction) throw new Error('Strict write transaction was ended by callback');
        assertStrictWritePragmas(db);
        if (activeLease(db, observed) !== revision) throw new Error('Strict root revision changed');
        const changed = db
          .prepare(
            'UPDATE strict_runs SET protocol_revision = protocol_revision + 1 WHERE root_id = ? AND protocol_revision = ?',
          )
          .run(observed.rootId, revision);
        if (changed.changes !== 1) throw new Error('Strict root revision changed');
        return result;
      } finally {
        open = false;
      }
    })
    .immediate();
}
