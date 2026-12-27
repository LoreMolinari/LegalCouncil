import type Database from 'better-sqlite3';
import type { ChildCheckpoint, RunSnapshot, Write } from '../types/run-store.js';
import { verifyCanonicalJson, type StrictWriteContext } from './strict-integrity.js';

/** Trusted, synchronous semantic validation, including secrets, replay, call/cost/transcript
 * correspondence and redaction. On a receipt replay, checkpoints are the current fenced history;
 * transition includes replay: true and the original write, action, checkpoint and transcript.
 * The validator must verify their relationship to that history even after the turn is retired.
 * It must inspect the database under this transaction, perform no writes or side effects, and
 * return literal true only for an admissible view and transition. */
export interface StrictActorValidator {
  validate(input: {
    db: Database.Database;
    snapshot: unknown;
    checkpoints: readonly unknown[];
    transition: unknown;
    stage: 'before' | 'after';
  }): true;
}

export interface ActorView {
  snapshot: RunSnapshot;
  checkpoints: ChildCheckpoint[];
  target: ChildCheckpoint;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function validId(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.trim() === value && !value.includes('\0')
  );
}
export function natural(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Verify every sibling as well as the snapshot before allowing any actor mutation. */
export function readActorView(
  db: Database.Database,
  ctx: StrictWriteContext,
  write: Write,
): ActorView {
  const root = db
    .prepare(
      `SELECT s.snapshot_json, s.snapshot_sha256, r.case_id FROM strict_runs s
    JOIN runs r ON r.id = s.root_id WHERE s.root_id = ? AND s.protocol_version = 1`,
    )
    .get(write.lease.rootId) as
    { snapshot_json: string; snapshot_sha256: string; case_id: string } | undefined;
  if (!root || !verifyCanonicalJson(root.snapshot_json, root.snapshot_sha256))
    throw new Error('Invalid strict snapshot');
  const snapshot: unknown = JSON.parse(root.snapshot_json);
  if (
    !object(snapshot) ||
    snapshot.version !== 1 ||
    !object(snapshot.root) ||
    snapshot.root.id !== write.lease.rootId ||
    snapshot.root.case_id !== root.case_id ||
    !Array.isArray(snapshot.children) ||
    snapshot.children.length === 0
  )
    throw new Error('Invalid strict snapshot identity');
  const ids: string[] = [];
  for (const child of snapshot.children as unknown[]) {
    if (
      !object(child) ||
      !validId(child.id) ||
      child.id === write.lease.rootId ||
      child.case_id !== root.case_id ||
      ids.includes(child.id)
    )
      throw new Error('Invalid strict children');
    ids.push(child.id);
  }
  const rows = db
    .prepare(`SELECT child_id, revision FROM strict_checkpoints WHERE root_id = ?`)
    .all(write.lease.rootId) as { child_id: string; revision: number }[];
  const count = db
    .prepare('SELECT COUNT(*) AS n FROM runs WHERE parent_run_id = ?')
    .get(write.lease.rootId) as { n: number };
  if (
    rows.length !== ids.length ||
    count.n !== ids.length ||
    rows.some((r) => !ids.includes(r.child_id))
  )
    throw new Error('Strict children mismatch');
  const checkpoints = rows.map(
    (row) =>
      ctx.fenceChild({ childId: row.child_id, expectedRevision: row.revision }) as ChildCheckpoint,
  );
  const target = checkpoints.find((cp) => cp.childId === write.childId);
  if (!target || target.revision !== write.expectedRevision)
    throw new Error('Invalid or stale strict checkpoint');
  return { snapshot: snapshot as RunSnapshot, checkpoints, target };
}

export function validateView(
  validator: StrictActorValidator | undefined,
  db: Database.Database,
  view: ActorView,
  transition: unknown,
  stage: 'before' | 'after',
): void {
  if (!validator || typeof validator.validate !== 'function')
    throw new Error('Strict actor validator required');
  // Do not leak validator exceptions (they may contain sensitive data).
  try {
    if (
      validator.validate({
        db,
        snapshot: structuredClone(view.snapshot),
        checkpoints: structuredClone(view.checkpoints),
        transition: structuredClone(transition),
        stage,
      }) !== true
    )
      throw new Error();
  } catch {
    throw new Error('Strict actor validation failed');
  }
}
