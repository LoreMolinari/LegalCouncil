import type Database from 'better-sqlite3';
import type { ChildCheckpoint, RunSnapshot } from '../types/run-store.js';
import type { StrictSnapshotValidator } from '../types/strict-snapshot-validation.js';
import { canonicalJson, verifyCanonicalJson } from './strict-integrity-json.js';

export type Row = Record<string, unknown>;
export const fail = (): never => {
  throw new Error('Invalid strict snapshot or history');
};
export const validId = (x: unknown): x is string =>
  typeof x === 'string' && x.length > 0 && x.trim() === x && !x.includes('\0');
const positive = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
export const natural = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
export const rows = (db: Database.Database, sql: string, arg: string): Row[] =>
  db.prepare(sql).all(arg) as Row[];

function freeze(value: unknown): void {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
}
export function validate(
  validator: StrictSnapshotValidator | undefined,
  input: Parameters<StrictSnapshotValidator>[0],
): void {
  if (typeof validator !== 'function') throw new Error('Strict validator unavailable');
  // Detach and freeze to prevent a validator from modifying the object we will persist or expose.
  const copy = JSON.parse(canonicalJson(input)) as Parameters<StrictSnapshotValidator>[0];
  freeze(copy);
  if (validator(copy) !== true) throw new Error('Strict validation failed');
}
export function decoded(json: unknown, hash: unknown): unknown {
  if (!verifyCanonicalJson(json, hash) || typeof json !== 'string') return fail();
  return JSON.parse(json) as unknown;
}
function sameJson(a: unknown, b: unknown): boolean {
  try {
    return canonicalJson(a) === canonicalJson(b);
  } catch {
    return false;
  }
}
function setup(row: Row, config: RunSnapshot['root'], parent: string | null): void {
  if (
    row.id !== config.id ||
    row.parent_run_id !== parent ||
    row.case_id !== config.case_id ||
    row.procedure_id !== config.procedure_id ||
    row.procedure_version !== String(config.procedure_version) ||
    row.n_runs !== config.n_runs ||
    row.cost_cap_usd !== config.cost_cap_usd ||
    row.cost_estimate_usd !== config.cost_estimate_usd ||
    row.started_at !== config.started_at
  )
    fail();
  try {
    if (
      !sameJson(JSON.parse(String(row.axes_json)), config.axes) ||
      !sameJson(JSON.parse(String(row.profile_json)), config.profile)
    )
      fail();
  } catch {
    fail();
  }
}
const RUN_COLUMNS = `id, case_id, procedure_id, procedure_version, n_runs, axes_json, status,
  started_at, completed_at, created_at, profile_json, cost_estimate_usd, cost_cap_usd,
  error_message, parent_run_id, owner_pid, heartbeat_at`;

export function hierarchy(db: Database.Database, rootId: string, snapshot: RunSnapshot): Row[] {
  if (
    !snapshot ||
    snapshot.version !== 1 ||
    !snapshot.root ||
    !Array.isArray(snapshot.children) ||
    snapshot.root.id !== rootId ||
    !validId(rootId) ||
    !positive(snapshot.root.n_runs) ||
    snapshot.children.length !== snapshot.root.n_runs ||
    !snapshot.procedure ||
    snapshot.procedure.id !== snapshot.root.procedure_id ||
    snapshot.procedure.version !== snapshot.root.procedure_version ||
    !snapshot.dossier ||
    snapshot.dossier.case_id !== snapshot.root.case_id
  )
    fail();
  const root = db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`).get(rootId) as
    Row | undefined;
  if (!root) return fail();
  setup(root, snapshot.root, null);
  const children = rows(db, `SELECT ${RUN_COLUMNS} FROM runs WHERE parent_run_id = ?`, rootId);
  if (children.length !== snapshot.children.length) fail();
  snapshot.children.forEach((child, i) => {
    if (
      !child ||
      child.id !== `${rootId}-${i + 1}` ||
      child.case_id !== snapshot.root.case_id ||
      child.procedure_id !== snapshot.root.procedure_id ||
      child.procedure_version !== snapshot.root.procedure_version
    )
      fail();
    const row = children.find((r) => r.id === child.id);
    if (!row) return fail();
    setup(row, child, rootId);
  });
  if (
    db
      .prepare(
        'SELECT 1 FROM runs WHERE parent_run_id IN (SELECT id FROM runs WHERE parent_run_id = ?) LIMIT 1',
      )
      .get(rootId)
  )
    fail();
  return [root, ...snapshot.children.map((c) => children.find((r) => r.id === c.id)!)];
}
export function checkpoint(value: unknown, childId: string, revision: unknown): ChildCheckpoint {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const cp = value as ChildCheckpoint;
  if (cp.version !== 1 || cp.childId !== childId || !positive(revision) || cp.revision !== revision)
    fail();
  return cp;
}
