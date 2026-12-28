import type Database from 'better-sqlite3';
import type { ChildCheckpoint } from '../types/run-store.js';
import type { StrictV2Snapshot } from '../types/strict-v2-history.js';
import type { StrictSnapshotValidator } from '../types/strict-snapshot-validation.js';
import { assertWithinGlobalBudget, type GlobalBudgetReader } from './global-budget-check.js';
import { hasStrictRecoveryRecords } from './strict-v2-legacy-isolation.js';
import { canonicalJson } from './strict-v2-canonical.js';
import { strictV2Write } from './strict-v2-connection.js';
import { createStrictV2InitialHistory } from './strict-v2-history.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from './strict-v2-attempt-migration.js';
import { assertStrictV2VersionedSchema } from './strict-v2-versioned-schema.js';

interface BootstrapInput {
  snapshot: StrictV2Snapshot;
  checkpoints: ChildCheckpoint[];
  owner: { pid: number; processIdentity: string; handshakeId: string };
  expectedStoredCapUsd?: number;
}

function requireSchema(db: Database.Database): void {
  try {
    assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS);
  } catch {
    throw new Error('Strict v2 schema unavailable or invalid');
  }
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

function requireSafeSnapshot(input: BootstrapInput): void {
  if (containsSecret(input.snapshot) || containsSecret(input.checkpoints))
    throw new Error('Strict v2 bootstrap contains secret fields');
  try {
    const provider = input.snapshot.run.provider;
    if (provider.provider === 'mock') {
      if (provider.baseUrl !== '' || provider.credentialScope !== '' || provider.model !== 'mock')
        throw new Error('unsafe mock provider');
      return;
    }
    const endpoint = new URL(provider.baseUrl);
    if (
      !['http:', 'https:'].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    )
      throw new Error('unsafe endpoint');
  } catch {
    throw new Error('Strict v2 bootstrap has an unsafe provider endpoint');
  }
}

function pendingRoot(
  db: Database.Database,
  snapshot: StrictV2Snapshot,
  expectedStoredCapUsd: number,
): void {
  const root = snapshot.run.root;
  const row = db
    .prepare(
      `SELECT parent_run_id, status, started_at, completed_at, owner_pid, heartbeat_at,
              error_message, case_id, procedure_id, procedure_version, n_runs,
              cost_estimate_usd, cost_cap_usd, axes_json, profile_json
       FROM main.runs WHERE id = ?`,
    )
    .get(root.id) as Record<string, unknown> | undefined;
  if (
    !row ||
    row.parent_run_id !== null ||
    row.status !== 'pending' ||
    row.started_at !== null ||
    row.completed_at !== null ||
    row.owner_pid !== null ||
    row.heartbeat_at !== null ||
    row.error_message !== null ||
    row.case_id !== root.case_id ||
    row.procedure_id !== root.procedure_id ||
    row.procedure_version !== String(root.procedure_version) ||
    row.n_runs !== root.n_runs ||
    row.cost_estimate_usd !== root.cost_estimate_usd ||
    row.cost_cap_usd !== expectedStoredCapUsd ||
    canonicalJson(JSON.parse(String(row.axes_json))) !== canonicalJson(root.axes) ||
    canonicalJson(JSON.parse(String(row.profile_json))) !== canonicalJson(root.profile) ||
    typeof root.started_at !== 'string' ||
    !root.started_at
  )
    throw new Error('Pending run setup changed or is invalid');
  if (hasStrictRecoveryRecords(db, root.id))
    throw new Error('Existing strict history or unsafe schema');
}

function validateFamily(db: Database.Database, snapshot: StrictV2Snapshot): void {
  const root = snapshot.run.root;
  const occupied = db
    .prepare(
      `SELECT 1 FROM main.runs WHERE parent_run_id = ? OR id IN
       (SELECT value FROM json_each(?)) LIMIT 1`,
    )
    .get(root.id, JSON.stringify(snapshot.run.children.map((child) => child.id)));
  if (occupied) throw new Error('Initial child already exists');
  const dossier = db
    .prepare('SELECT id, facts, issues, timeline, finalized FROM main.dossier WHERE case_id = ?')
    .get(root.case_id) as Record<string, unknown> | undefined;
  if (
    !dossier ||
    dossier.finalized !== 1 ||
    dossier.id !== snapshot.run.dossier.id ||
    dossier.facts !== snapshot.run.dossier.facts ||
    dossier.issues !== snapshot.run.dossier.issues ||
    dossier.timeline !== snapshot.run.dossier.timeline
  )
    throw new Error('Finalized dossier changed or is unavailable');
}

function reserve(
  db: Database.Database,
  snapshot: StrictV2Snapshot,
  owner: BootstrapInput['owner'],
  budget: number,
): void {
  const root = snapshot.run.root;
  if (!Number.isFinite(root.cost_cap_usd) || root.cost_cap_usd <= 0)
    throw new Error('Invalid reservation cap');
  assertWithinGlobalBudget(db, root.cost_cap_usd, budget);
  const changed = db
    .prepare(
      `UPDATE main.runs SET status = 'running', started_at = ?, owner_pid = ?, heartbeat_at = ?,
         cost_cap_usd = ?
       WHERE id = ? AND status = 'pending' AND parent_run_id IS NULL`,
    )
    .run(root.started_at, owner.pid, root.started_at, root.cost_cap_usd, root.id);
  if (changed.changes !== 1) throw new Error('Pending run reservation conflict');
  const insert = db.prepare(
    `INSERT INTO main.runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
       status, started_at, profile_json, cost_estimate_usd, cost_cap_usd, parent_run_id)
     VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
  );
  for (const child of snapshot.run.children)
    insert.run(
      child.id,
      child.case_id,
      child.procedure_id,
      String(child.procedure_version),
      child.n_runs,
      canonicalJson(child.axes),
      child.started_at,
      canonicalJson(child.profile),
      child.cost_estimate_usd,
      child.cost_cap_usd,
      root.id,
    );
}

/**
 * Isolated persistence prototype, not launch authorization. The trusted synchronous budget
 * reader runs under the reservation lock. This low-level primitive requires a trusted validator
 * and does not itself guarantee snapshot semantics; callers must not supply a permissive callback.
 * Field and URL checks do not prove absence of secrets. Neither callback may write or mutate the
 * connection. No worker may be started from this result.
 */
export function bootstrapStrictV2Launch(
  db: Database.Database,
  input: BootstrapInput,
  readBudget: GlobalBudgetReader,
  validator: StrictSnapshotValidator,
): void {
  const frozen = JSON.parse(canonicalJson(input)) as BootstrapInput;
  strictV2Write(db, () => {
    requireSchema(db);
    requireSafeSnapshot(frozen);
    const expectedStoredCapUsd =
      frozen.expectedStoredCapUsd ?? frozen.snapshot.run.root.cost_cap_usd;
    // Only compared with the row, so a replacement cap can correct an out-of-range stored one.
    // `reserve` checks the cap that is written.
    if (!Number.isFinite(expectedStoredCapUsd)) throw new Error('Invalid expected stored cap');
    pendingRoot(db, frozen.snapshot, expectedStoredCapUsd);
    validateFamily(db, frozen.snapshot);
    reserve(db, frozen.snapshot, frozen.owner, readBudget(db));
    createStrictV2InitialHistory(db, frozen.snapshot, frozen.checkpoints, frozen.owner, validator);
  });
}
