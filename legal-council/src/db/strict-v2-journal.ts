import type Database from 'better-sqlite3';
import { canonicalJson, canonicalJsonSha256, decodeCanonicalBlob } from './strict-v2-canonical.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';
import type { ChildCheckpoint } from '../types/run-store.js';
import type { StrictV2Snapshot } from '../types/strict-v2-history.js';

export interface StrictV2Event {
  rootId: string;
  generation: number;
  workerPid: number;
  processIdentity: string;
  handshakeNonceId: string;
  operationId: string;
  kind: string;
  arguments: unknown;
  child?: { id: string; expectedRevision: number; checkpoint: unknown };
  createdAt: string;
}
interface ReceiptRow {
  root_id: string;
  generation: number;
  kind: string;
  arguments_bytes: Buffer;
  arguments_sha256: string;
  result_bytes: Buffer;
  result_sha256: string;
  root_revision: number;
  journal_arguments_bytes: Buffer;
  journal_arguments_sha256: string;
  journal_root_id: string;
  journal_generation: number;
  operation_type: string;
  protocol_version: number;
  child_id: string | null;
  pre_child_revision: number | null;
  post_child_revision: number | null;
  checkpoint_sha256: string | null;
}

function id(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}
function unpack(bytes: Buffer, hash: string): unknown {
  return decodeCanonicalBlob(bytes, hash);
}
function input(event: StrictV2Event): unknown {
  return {
    rootId: event.rootId,
    generation: event.generation,
    workerPid: event.workerPid,
    processIdentity: event.processIdentity,
    handshakeNonceId: event.handshakeNonceId,
    operationId: event.operationId,
    kind: event.kind,
    arguments: event.arguments,
    child: event.child ?? null,
  };
}
function validate(event: StrictV2Event): void {
  if (
    !event ||
    !id(event.rootId) ||
    !id(event.operationId) ||
    !id(event.kind) ||
    !id(event.processIdentity) ||
    !id(event.handshakeNonceId) ||
    !id(event.createdAt) ||
    !Number.isSafeInteger(event.generation) ||
    event.generation <= 0 ||
    !Number.isSafeInteger(event.workerPid) ||
    event.workerPid <= 0 ||
    (event.child &&
      (!id(event.child.id) ||
        !Number.isSafeInteger(event.child.expectedRevision) ||
        event.child.expectedRevision < 0))
  )
    throw new Error('Invalid strict v2 event');
}
function existing(
  db: Database.Database,
  event: StrictV2Event,
): { result: unknown; revision: number; replayed: true } | null {
  const row = db
    .prepare(
      `SELECT r.root_id, r.generation, r.kind, r.arguments_bytes, r.arguments_sha256,
    r.result_bytes, r.result_sha256, j.root_revision, j.arguments_bytes AS journal_arguments_bytes,
    j.arguments_sha256 AS journal_arguments_sha256, j.root_id AS journal_root_id,
    j.generation AS journal_generation, j.operation_type, j.protocol_version,
    j.child_id, j.pre_child_revision, j.post_child_revision, j.checkpoint_sha256
    FROM strict_v2_operation_receipts r
    JOIN strict_v2_journal j ON j.operation_id = r.operation_id WHERE r.operation_id = ?`,
    )
    .get(event.operationId) as ReceiptRow | undefined;
  if (!row) return null;
  const stored = unpack(row.arguments_bytes, row.arguments_sha256);
  const journal = unpack(row.journal_arguments_bytes, row.journal_arguments_sha256);
  const result = unpack(row.result_bytes, row.result_sha256);
  if (
    canonicalJson(stored) !== canonicalJson(journal) ||
    row.journal_root_id !== row.root_id ||
    row.journal_generation !== row.generation ||
    row.operation_type !== row.kind ||
    row.protocol_version !== 2 ||
    !Number.isSafeInteger(row.root_revision) ||
    row.root_revision < 1 ||
    row.child_id !== (event.child?.id ?? null) ||
    row.pre_child_revision !== (event.child?.expectedRevision ?? null) ||
    row.post_child_revision !== (event.child ? event.child.expectedRevision + 1 : null) ||
    row.checkpoint_sha256 !== (event.child ? canonicalJsonSha256(event.child.checkpoint) : null)
  )
    throw new Error('Inconsistent strict v2 journal receipt');
  if (
    row.root_id !== event.rootId ||
    row.generation !== event.generation ||
    row.kind !== event.kind ||
    canonicalJson(stored) !== canonicalJson(input(event))
  )
    throw new Error('Strict v2 operation conflict');
  return { result, revision: row.root_revision, replayed: true };
}

function updateCheckpoint(db: Database.Database, event: StrictV2Event): string | null {
  let checkpointHash: string | null = null;
  if (event.child) {
    const current = db
      .prepare(
        'SELECT child_revision, checkpoint_bytes, checkpoint_sha256 FROM strict_v2_checkpoints WHERE root_id = ? AND child_id = ?',
      )
      .get(event.rootId, event.child.id) as
      { child_revision: number; checkpoint_bytes: Buffer; checkpoint_sha256: string } | undefined;
    if (!current || current.child_revision !== event.child.expectedRevision)
      throw new Error('Strict v2 checkpoint conflict');
    unpack(current.checkpoint_bytes, current.checkpoint_sha256);
    checkpointHash = canonicalJsonSha256(event.child.checkpoint);
    const changed = db
      .prepare(
        `UPDATE strict_v2_checkpoints SET child_revision = child_revision + 1,
      checkpoint_bytes = ?, checkpoint_sha256 = ? WHERE root_id = ? AND child_id = ? AND child_revision = ?`,
      )
      .run(
        Buffer.from(canonicalJson(event.child.checkpoint)),
        checkpointHash,
        event.rootId,
        event.child.id,
        event.child.expectedRevision,
      );
    if (changed.changes !== 1) throw new Error('Strict v2 checkpoint conflict');
  }
  return checkpointHash;
}

function persistEvent(
  db: Database.Database,
  event: StrictV2Event,
  result: unknown,
  revision: number,
): void {
  const args = input(event);
  const argsBytes = Buffer.from(canonicalJson(args));
  const argsHash = canonicalJsonSha256(args);
  const resultBytes = Buffer.from(canonicalJson(result));
  const resultHash = canonicalJsonSha256(result);
  const checkpointHash = updateCheckpoint(db, event);
  db.prepare(
    `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id, operation_type,
    generation, child_id, pre_child_revision, post_child_revision, arguments_bytes, arguments_sha256, checkpoint_sha256, created_at)
    VALUES (?, ?, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.rootId,
    revision,
    event.operationId,
    event.kind,
    event.generation,
    event.child?.id ?? null,
    event.child?.expectedRevision ?? null,
    event.child ? event.child.expectedRevision + 1 : null,
    argsBytes,
    argsHash,
    checkpointHash,
    event.createdAt,
  );
  db.prepare(
    `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind, arguments_bytes,
    arguments_sha256, result_bytes, result_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.operationId,
    event.rootId,
    event.generation,
    event.kind,
    argsBytes,
    argsHash,
    resultBytes,
    resultHash,
  );
}

interface InitialHistory {
  snapshot: StrictV2Snapshot;
  checkpoints: ChildCheckpoint[];
  workerPid: number;
  processIdentity: string;
  handshakeNonceId: string;
  operationId: string;
  createdAt: string;
}

function containsSecret(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsSecret);
  return Object.entries(value).some(
    ([key, child]) =>
      /^(api[_-]?key|authorization|password|secret|access[_-]?token|bearer)$/i.test(key) ||
      containsSecret(child),
  );
}

function validateInitialInput(input: InitialHistory): void {
  const {
    snapshot,
    checkpoints,
    workerPid,
    processIdentity,
    handshakeNonceId,
    operationId,
    createdAt,
  } = input;
  const root = snapshot?.run?.root;
  const children = snapshot?.run?.children;
  if (
    snapshot?.protocol !== 2 ||
    snapshot.origin !== 'strict-initial-launch' ||
    snapshot.engineRevision !== 'strict-worker-v1' ||
    snapshot.run.engineRevision !== snapshot.engineRevision ||
    !root ||
    !id(root.id) ||
    root.status !== 'running' ||
    root.total_spend_usd !== 0 ||
    !Number.isFinite(root.cost_cap_usd) ||
    root.cost_cap_usd <= 0 ||
    !Array.isArray(children) ||
    children.length !== root.n_runs ||
    children.length === 0 ||
    !Array.isArray(checkpoints) ||
    checkpoints.length !== children.length ||
    new Set(children.map((child) => child.id)).size !== children.length ||
    workerPid !== process.pid ||
    !id(processIdentity) ||
    !id(handshakeNonceId) ||
    !id(operationId) ||
    !id(createdAt) ||
    containsSecret(snapshot)
  )
    throw new Error('Invalid strict v2 initial history');
}

function validateInitialRows(db: Database.Database, input: InitialHistory): void {
  const { snapshot, checkpoints } = input;
  const { root, children } = snapshot.run;
  const rootRow = db
    .prepare('SELECT case_id, parent_run_id, status, cost_cap_usd FROM runs WHERE id = ?')
    .get(root.id) as
    | { case_id: string; parent_run_id: string | null; status: string; cost_cap_usd: number }
    | undefined;
  if (
    !rootRow ||
    rootRow.parent_run_id !== null ||
    rootRow.case_id !== root.case_id ||
    rootRow.status !== 'running' ||
    rootRow.cost_cap_usd !== root.cost_cap_usd
  )
    throw new Error('Strict v2 initial root mismatch');
  const checkpointMap = new Map(checkpoints.map((cp) => [cp.childId, cp]));
  if (checkpointMap.size !== children.length)
    throw new Error('Strict v2 initial checkpoints mismatch');
  for (const child of children) {
    const cp = checkpointMap.get(child.id);
    const row = db
      .prepare('SELECT case_id, parent_run_id, status FROM runs WHERE id = ?')
      .get(child.id) as
      { case_id: string; parent_run_id: string | null; status: string } | undefined;
    if (
      !row ||
      row.parent_run_id !== root.id ||
      row.case_id !== root.case_id ||
      row.status !== 'running' ||
      child.case_id !== root.case_id ||
      child.status !== 'running' ||
      child.id === root.id ||
      !cp ||
      cp.version !== 1 ||
      cp.revision !== 1 ||
      cp.openTurn !== null ||
      cp.terminal !== null ||
      cp.machine?.status !== 'running' ||
      cp.machine.turnsTaken !== 0
    )
      throw new Error('Strict v2 initial child mismatch');
  }
}

/** Diagnostic initial-history primitive, not launch admission or budget reservation. The caller
 * supplies the machine-derived initial checkpoints and must validate all snapshot semantics.
 * No production launch or resume may use this as an authorization decision. */
export function createStrictV2InitialHistory(db: Database.Database, input: InitialHistory): void {
  assertStrictV2Transaction(db);
  db.transaction(() => {
    validateInitialInput(input);
    validateInitialRows(db, input);
    const {
      snapshot,
      checkpoints,
      workerPid,
      processIdentity,
      handshakeNonceId,
      operationId,
      createdAt,
    } = input;
    const root = snapshot.run.root;
    const bytes = Buffer.from(canonicalJson(snapshot));
    const hash = canonicalJsonSha256(snapshot);
    db.prepare(
      `INSERT INTO strict_v2_roots VALUES (?, 2, ?, 'strict_initial_launch', ?, ?, ?, 0, 1)`,
    ).run(root.id, snapshot.engineRevision, bytes, hash, root.cost_cap_usd);
    db.prepare(`INSERT INTO strict_v2_attempts VALUES (?, 1, ?, ?, ?, 'active', ?, NULL)`).run(
      root.id,
      workerPid,
      processIdentity,
      handshakeNonceId,
      createdAt,
    );
    const insert = db.prepare('INSERT INTO strict_v2_checkpoints VALUES (?, ?, 1, ?, ?)');
    for (const cp of checkpoints)
      insert.run(root.id, cp.childId, Buffer.from(canonicalJson(cp)), canonicalJsonSha256(cp));
    appendStrictV2Event(
      db,
      {
        rootId: root.id,
        generation: 1,
        workerPid,
        processIdentity,
        handshakeNonceId,
        operationId,
        kind: 'launch',
        arguments: { snapshotSha256: hash },
        createdAt,
      },
      null,
    );
  })();
}

/**
 * A low-level persistence primitive, not a validator or dispatch permission. The coordinator
 * must call it inside strictV2Write and atomically publish every related cost/transcript/call
 * receipt; on replay it must not repeat those side effects. Semantic replay and secret checks
 * are mandatory before production use. createdAt is metadata, not an idempotency argument.
 */
export function appendStrictV2Event(
  db: Database.Database,
  event: StrictV2Event,
  result: unknown,
): { result: unknown; revision: number; replayed: boolean } {
  assertStrictV2Transaction(db);
  validate(event);
  const previous = existing(db, event);
  if (previous) return previous;
  if (event.workerPid !== process.pid) throw new Error('Strict v2 worker PID mismatch');
  const lease = db
    .prepare(
      `SELECT r.root_revision FROM strict_v2_roots r JOIN strict_v2_attempts a
    ON a.root_id = r.root_id AND a.generation = r.active_generation
    WHERE r.root_id = ? AND a.generation = ? AND a.worker_pid = ? AND a.process_identity = ?
      AND a.handshake_nonce_id = ? AND a.state = 'active'`,
    )
    .get(
      event.rootId,
      event.generation,
      event.workerPid,
      event.processIdentity,
      event.handshakeNonceId,
    ) as { root_revision: number } | undefined;
  if (
    !lease ||
    !Number.isSafeInteger(lease.root_revision) ||
    lease.root_revision >= Number.MAX_SAFE_INTEGER
  )
    throw new Error('Strict v2 lease unavailable');
  const revision = lease.root_revision + 1;
  persistEvent(db, event, result, revision);
  const updated = db
    .prepare('UPDATE strict_v2_roots SET root_revision = ? WHERE root_id = ? AND root_revision = ?')
    .run(revision, event.rootId, lease.root_revision);
  if (updated.changes !== 1) throw new Error('Strict v2 root revision conflict');
  return { result, revision, replayed: false };
}
