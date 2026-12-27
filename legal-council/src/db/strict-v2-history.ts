import type Database from 'better-sqlite3';
import SqliteDatabase from 'better-sqlite3';
import type { ChildCheckpoint } from '../types/run-store.js';
import type { StrictV2Snapshot } from '../types/strict-v2-history.js';
import type { StrictSnapshotValidator } from '../types/strict-snapshot-validation.js';
import { canonicalJson, canonicalJsonSha256 } from './strict-v2-canonical.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';
import { appendStrictV2Event } from './strict-v2-journal.js';
import { checkpoint, fail, hierarchy, validate } from './strict-snapshot-validation.js';
import { assertGenerationPricingEvidenceSchema } from './generation-pricing-evidence.js';
import type {
  RawAttemptRow,
  RawCallRow,
  RawCheckpointRow,
  RawCostRow,
  RawJournalRow,
  RawOpRow,
  RawRootRow,
  RawTranscriptRow,
} from './strict-v2-adapter-rows.js';
import type { RawOutcomeRow } from './strict-v2-outcome-projection.js';

interface StrictV2RawHistory {
  roots: RawRootRow[];
  runs: Record<string, unknown>[];
  attempts: RawAttemptRow[];
  checkpoints: RawCheckpointRow[];
  journal: RawJournalRow[];
  operations: RawOpRow[];
  calls: RawCallRow[];
  decisions: Record<string, unknown>[];
  spawnCapabilities: Record<string, unknown>[];
  spawnBindings: Record<string, unknown>[];
  costs: RawCostRow[];
  transcripts: RawTranscriptRow[];
  outcomes: RawOutcomeRow[];
}

// Include cross-owned evidence for connected runs, not merely rows claiming this root. The
// validator must reject foreign ownership and extras; filtering those away would conceal corruption.
const FAMILY = `WITH RECURSIVE family(id) AS (
  SELECT ? UNION SELECT r.id FROM runs r JOIN family f ON r.parent_run_id = f.id
  UNION SELECT r.parent_run_id FROM runs r JOIN family f ON r.id = f.id WHERE r.parent_run_id IS NOT NULL
  UNION SELECT o.id FROM run_outcomes o JOIN family f ON o.run_id = f.id
  UNION SELECT o.run_id FROM run_outcomes o JOIN family f ON o.id = f.id
), evidence(kind, id) AS (
  SELECT 'op', operation_id FROM strict_v2_journal
    WHERE root_id IN (SELECT id FROM family) OR child_id IN (SELECT id FROM family)
  UNION SELECT 'op', operation_id FROM strict_v2_operation_receipts WHERE root_id IN (SELECT id FROM family)
  UNION SELECT 'call', call_id FROM strict_v2_call_receipts
    WHERE root_id IN (SELECT id FROM family) OR child_id IN (SELECT id FROM family)
  UNION SELECT 'call', c.call_id FROM strict_v2_call_receipts c JOIN evidence e
    ON e.kind = 'op' AND e.id = c.operation_id
  UNION SELECT 'op', c.operation_id FROM strict_v2_call_receipts c JOIN evidence e
    ON e.kind = 'call' AND e.id = c.call_id
)`;

function rows<T = Record<string, unknown>>(db: Database.Database, sql: string, root: string): T[] {
  return db.prepare(sql).all(root) as T[];
}
function hasSpawnEvidence(db: Database.Database): boolean {
  const capabilityTables = db
    .prepare(
      `SELECT name FROM main.sqlite_master
       WHERE type = 'table' AND name IN ('strict_v2_spawn_capabilities', 'strict_v2_spawn_capability_bindings')`,
    )
    .all();
  const marker = db.prepare('SELECT 1 FROM main._migrations WHERE version = 17').get();
  if (capabilityTables.length !== (marker ? 2 : 0))
    throw new SqliteDatabase.SqliteError(
      'Strict v2 spawn evidence schema unavailable',
      'SQLITE_ERROR',
    );
  return Boolean(marker);
}

function readHistory(db: Database.Database, root: string): StrictV2RawHistory {
  const family = <T = Record<string, unknown>>(sql: string): T[] =>
    rows<T>(db, `${FAMILY} ${sql}`, root);
  const marker = hasSpawnEvidence(db);
  return {
    roots:
      family<RawRootRow>(`SELECT root_id, protocol_version, engine_revision, launch_origin, snapshot_bytes,
      snapshot_sha256, full_cap, root_revision, active_generation FROM strict_v2_roots
      WHERE root_id IN (SELECT id FROM family)`),
    runs: family(`SELECT id, case_id, procedure_id, procedure_version, n_runs, axes_json, status,
      started_at, completed_at, created_at, profile_json, cost_estimate_usd, cost_cap_usd,
      error_message, parent_run_id, owner_pid, heartbeat_at FROM runs WHERE id IN (SELECT id FROM family)`),
    attempts:
      family<RawAttemptRow>(`SELECT root_id, generation, worker_pid, process_identity, handshake_nonce_id,
      state, started_at, ended_at FROM strict_v2_attempts WHERE root_id IN (SELECT id FROM family)`),
    checkpoints:
      family<RawCheckpointRow>(`SELECT root_id, child_id, child_revision, checkpoint_bytes, checkpoint_sha256
      FROM strict_v2_checkpoints WHERE root_id IN (SELECT id FROM family) OR child_id IN (SELECT id FROM family)`),
    journal:
      family<RawJournalRow>(`SELECT root_id, root_revision, protocol_version, operation_id, operation_type,
      generation, child_id, pre_child_revision, post_child_revision, arguments_bytes, arguments_sha256,
      checkpoint_sha256, created_at FROM strict_v2_journal WHERE root_id IN (SELECT id FROM family)
      OR child_id IN (SELECT id FROM family)
      OR operation_id IN (SELECT id FROM evidence WHERE kind = 'op')
      ORDER BY root_id, root_revision`),
    operations:
      family<RawOpRow>(`SELECT operation_id, root_id, generation, kind, arguments_bytes, arguments_sha256,
      result_bytes, result_sha256 FROM strict_v2_operation_receipts WHERE root_id IN (SELECT id FROM family)
      OR operation_id IN (SELECT id FROM evidence WHERE kind = 'op')`),
    calls:
      family<RawCallRow>(`SELECT call_id, phase, operation_id, root_id, generation, child_id, turn_ordinal,
      actor_index, receipt_bytes, receipt_sha256 FROM strict_v2_call_receipts
      WHERE root_id IN (SELECT id FROM family) OR child_id IN (SELECT id FROM family)
      OR operation_id IN (SELECT id FROM evidence WHERE kind = 'op')
      OR call_id IN (SELECT id FROM evidence WHERE kind = 'call')`),
    decisions: family(`SELECT root_id, request_id, approval_bytes, approval_sha256, decision, code,
      receipt_bytes, receipt_sha256, generation, decided_at FROM strict_v2_resume_decisions
      WHERE root_id IN (SELECT id FROM family)`),
    spawnCapabilities: marker
      ? family(`SELECT root_id, generation, capability_sha256, created_at
        FROM main.strict_v2_spawn_capabilities WHERE root_id IN (SELECT id FROM family)`)
      : [],
    spawnBindings: marker
      ? family(`SELECT root_id, generation, worker_pid, process_identity, bound_at
        FROM main.strict_v2_spawn_capability_bindings WHERE root_id IN (SELECT id FROM family)`)
      : [],
    costs:
      family<RawCostRow>(`SELECT id, run_id, timestamp, provider, model, cost_usd, input_tokens, output_tokens,
      total_tokens FROM cost_events WHERE run_id IN (SELECT id FROM family)`),
    transcripts:
      family<RawTranscriptRow>(`SELECT id, run_id, sequence_number, actor, act_type, content, is_ai_generated,
      phase_id, turn_act, timestamp, created_at FROM transcripts WHERE run_id IN (SELECT id FROM family)`),
    outcomes:
      family<RawOutcomeRow>(`SELECT id, run_id, procedure_id, fatti, diritto, motivazione, dispositivo,
      normalized_outcome, penal_outcome_json, total_spend_usd, generated_at FROM run_outcomes
      WHERE run_id IN (SELECT id FROM family) OR id IN (SELECT id FROM family)`),
  };
}

/** Raw untrusted rows only, not a validator or eligibility result. The caller must check every
 * byte, identity and projection against the agreed neutral history DTO. A standalone read owns
 * one deferred SQLite snapshot; a coordinator already in an immediate transaction reads that one. */
export function collectStrictV2RawHistory(
  db: Database.Database,
  rootId: string,
): StrictV2RawHistory {
  if (typeof rootId !== 'string' || rootId.length === 0 || rootId.length > 512)
    throw new Error('Invalid strict v2 root');
  if (db.inTransaction) return readHistory(db, rootId);
  return db.transaction(() => readHistory(db, rootId)).deferred();
}

/** Collect v19 rows alongside legacy history in one snapshot without changing its hash shape. */
export function collectStrictV2RawHistoryWithPricing(
  db: Database.Database,
  rootId: string,
): { history: StrictV2RawHistory; pricingEvidence: Record<string, unknown>[] } {
  const read = () => {
    assertGenerationPricingEvidenceSchema(db);
    const history = collectStrictV2RawHistory(db, rootId);
    const pricingEvidence = rows(
      db,
      `${FAMILY} SELECT root_id, generation, evidence_bytes, evidence_sha256
       FROM main.strict_v2_generation_pricing_evidence
       WHERE root_id IN (SELECT id FROM family) ORDER BY root_id, generation`,
      rootId,
    );
    return { history, pricingEvidence };
  };
  return db.inTransaction ? read() : db.transaction(read).deferred();
}

type InitialOwner = { pid: number; processIdentity: string; handshakeId: string };

function validateInitialHistory(
  db: Database.Database,
  frozen: StrictV2Snapshot,
  cps: ChildCheckpoint[],
  owner: InitialOwner,
  validator: StrictSnapshotValidator,
): void {
  const run = frozen.run;
  if (
    frozen.protocol !== 2 ||
    frozen.origin !== 'strict-initial-launch' ||
    frozen.engineRevision !== 'strict-worker-v1' ||
    run.engineRevision !== frozen.engineRevision ||
    canonicalJson(frozen.pricing) !== canonicalJson(run.pricing) ||
    owner.pid !== process.pid ||
    !owner.processIdentity ||
    !owner.handshakeId ||
    !Number.isFinite(run.root.cost_cap_usd) ||
    run.root.cost_cap_usd <= 0
  )
    fail();
  const family = hierarchy(db, run.root.id, run);
  if (
    family[0].owner_pid !== owner.pid ||
    family.some((r) => r.status !== 'running') ||
    [run.root, ...run.children].some(
      (r) => r.status !== 'running' || r.completed_at !== null || r.total_spend_usd !== 0,
    ) ||
    !Array.isArray(cps) ||
    cps.length !== run.children.length
  )
    fail();
  cps.forEach((cp, i) => {
    checkpoint(cp, run.children[i].id, 1);
    if (
      cp.openTurn !== null ||
      cp.terminal !== null ||
      cp.machine.status !== 'running' ||
      cp.machine.turnsTaken !== 0 ||
      cp.machine.error !== null
    )
      fail();
  });
  for (const row of family) {
    if (
      db.prepare('SELECT 1 FROM transcripts WHERE run_id = ?').get(row.id) ||
      db.prepare('SELECT 1 FROM cost_events WHERE run_id = ?').get(row.id) ||
      db.prepare('SELECT 1 FROM run_outcomes WHERE run_id = ? OR id = ?').get(row.id, row.id)
    )
      fail();
  }
  validate(validator, {
    mode: 'initial',
    view: { snapshot: run, children: cps, recordedSpendUsd: 0 },
    calls: [],
    costs: [],
    transcripts: [],
    outcomes: [],
  });
}

function insertInitialHistory(
  db: Database.Database,
  frozen: StrictV2Snapshot,
  cps: ChildCheckpoint[],
  owner: InitialOwner,
): void {
  const run = frozen.run;
  const snapshotHash = canonicalJsonSha256(frozen);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO strict_v2_roots VALUES (?, 2, ?, 'strict_initial_launch', ?, ?, ?, 0, 1)`,
  ).run(
    run.root.id,
    frozen.engineRevision,
    Buffer.from(canonicalJson(frozen)),
    snapshotHash,
    run.root.cost_cap_usd,
  );
  db.prepare(`INSERT INTO strict_v2_attempts VALUES (?, 1, ?, ?, ?, 'active', ?, NULL)`).run(
    run.root.id,
    owner.pid,
    owner.processIdentity,
    owner.handshakeId,
    now,
  );
  const insert = db.prepare('INSERT INTO strict_v2_checkpoints VALUES (?, ?, 1, ?, ?)');
  for (const cp of cps)
    insert.run(run.root.id, cp.childId, Buffer.from(canonicalJson(cp)), canonicalJsonSha256(cp));
  appendStrictV2Event(
    db,
    {
      rootId: run.root.id,
      generation: 1,
      workerPid: owner.pid,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
      operationId: `launch-v2:${canonicalJsonSha256(run.root.id)}`,
      kind: 'launch',
      arguments: { snapshotSha256: snapshotHash },
      createdAt: now,
    },
    null,
  );
}

/** Bootstrap evidence for an already-reserved initial run. This does not reserve budget or
 * authorize execution. Caller owns the strict immediate transaction and semantic validator. */
export function createStrictV2InitialHistory(
  db: Database.Database,
  snapshot: StrictV2Snapshot,
  initial: ChildCheckpoint[],
  owner: InitialOwner,
  validator: StrictSnapshotValidator,
): void {
  assertStrictV2Transaction(db);
  // Savepoint ensures a caught error cannot commit a partial bootstrap.
  db.transaction(() => {
    const frozen = JSON.parse(canonicalJson(snapshot)) as StrictV2Snapshot;
    const cps = JSON.parse(canonicalJson(initial)) as ChildCheckpoint[];
    validateInitialHistory(db, frozen, cps, owner, validator);
    insertInitialHistory(db, frozen, cps, owner);
  })();
}
