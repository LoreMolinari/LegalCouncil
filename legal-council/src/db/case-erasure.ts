/**
 * Erase a case and everything that belongs to it, including the strict-v2 history of its
 * finished runs. This is the only path that may remove append-only strict evidence; every other
 * legacy write stays behind `legacyWrite` and the append-only triggers.
 *
 * Data shape, derived from `sqlite_master` on every call:
 * - `cases` (by `id`), `runs` (by `id`, every run and sub-run of the case);
 * - tables with a `case_id` column (dossier, documents, insights);
 * - tables with a `run_id` column (transcripts, cost events, outcomes);
 * - every `strict_v2_*` table, by `root_id` (roots, attempts, checkpoints, journal, receipts,
 *   settlements and the v12 to v19 side tables). A strict table without `root_id` stops the
 *   erasure, because its ownership cannot be established.
 * Rows are deleted children first, in the order the foreign keys require.
 */

import type Database from 'better-sqlite3';
import { LegacyIsolationError } from '../types/legacy-isolation-error.js';
import { clearErasureResidue } from './case-erasure-residue.js';
import { hasDurableRootsTable } from './legacy-durable-recovery.js';
import { claimStrictV2Execution } from './strict-v2-execution-claim.js';
import {
  hasPrototypeStrictRecords,
  RUN_FAMILY_CTE,
  strictV2SchemaIsUnsafe,
} from './strict-v2-legacy-isolation.js';
import { claimStrictV2Parent } from './strict-v2-parent-claim.js';

type CaseErasure = 'erased' | 'not_found' | 'active';

interface ErasureTarget {
  table: string;
  column: 'id' | 'case_id' | 'run_id' | 'root_id';
  strict: boolean;
  hasChildId: boolean;
}

interface Released {
  release(): void;
}

/** Attempt states that may still have a worker or an unsettled reservation. */
const LIVE_ATTEMPT_STATES = ['unbound', 'active', 'draining'];
const PROTOTYPE_PREFIXES = ['strict_', 'durable_'];

/**
 * Erase the case when every run is finished and released. Returns `active` while a run is
 * running, `isLaunching` reports one of its runs, an attempt is not terminal, or another worker
 * holds (or this process cannot take) a strict claim on one of its roots. Throws
 * `LegacyIsolationError` when the strict schema is unsafe, evidence links the case to runs
 * outside it, or a run of another case has its parent in the case. `beforeDelete` runs in the
 * erasing transaction just before the rows go, so it sees what another process committed first.
 * Owns its transactions, because claims cannot be taken inside one. After an erasure it truncates the -wal file and, once per
 * database, vacuums it (see `clearErasureResidue`).
 */
export function eraseCase(
  db: Database.Database,
  caseId: string,
  isLaunching: (runIds: readonly string[]) => boolean = () => false,
  beforeDelete: () => void = () => {},
): CaseErasure {
  if (db.inTransaction) throw new Error('Case erasure must own its transaction');
  const roots = db.transaction(() => rootsToClaim(db, caseId)).deferred();
  if (roots === 'active') return 'active';
  const claims = claimRoots(db, roots);
  if (!claims) return 'active';
  let outcome: CaseErasure;
  try {
    outcome = db
      .transaction(() => eraseInTransaction(db, caseId, new Set(roots), isLaunching, beforeDelete))
      .immediate();
  } finally {
    releaseAll(claims);
  }
  if (outcome === 'erased') clearErasureResidue(db);
  return outcome;
}

/** A claim that fails to release stays retained by its module and only blocks its own root,
 * which is either erased or still settled. */
function releaseAll(claims: readonly Released[]): void {
  for (const claim of claims) {
    try {
      claim.release();
    } catch {
      // Retained until the process exits.
    }
  }
}

/** Roots whose claims must be held during the erasure, or `active` when one is clearly live. */
function rootsToClaim(db: Database.Database, caseId: string): string[] | 'active' {
  const runIds = runIdsOf(db, caseId);
  const targets = erasureTargets(db);
  assertErasable(db, runIds, targets);
  if (hasLiveRun(db, caseId, runIds, targets)) return 'active';
  return strictRootsOf(db, runIds, targets);
}

/** Hold the execution and parent claim of every root, proving no cooperating worker holds one. */
function claimRoots(db: Database.Database, roots: readonly string[]): Released[] | undefined {
  // Claims need a file database; no worker can hold a claim on an in-memory one.
  if (db.memory || roots.length === 0) return [];
  const held: Released[] = [];
  try {
    for (const root of roots) {
      held.push(claimStrictV2Execution(db, root));
      held.push(claimStrictV2Parent(db, root));
    }
    return held;
  } catch {
    releaseAll(held);
    return undefined;
  }
}

function eraseInTransaction(
  db: Database.Database,
  caseId: string,
  claimed: ReadonlySet<string>,
  isLaunching: (runIds: readonly string[]) => boolean,
  beforeDelete: () => void,
): CaseErasure {
  if (db.pragma('foreign_keys', { simple: true }) !== 1)
    throw new Error('Case erasure requires foreign_keys ON');
  if (!db.prepare('SELECT 1 FROM cases WHERE id = ?').get(caseId)) return 'not_found';
  const runIds = runIdsOf(db, caseId);
  const targets = erasureTargets(db);
  assertErasable(db, runIds, targets);
  if (hasLiveRun(db, caseId, runIds, targets) || isLaunching(runIds)) return 'active';
  const roots = strictRootsOf(db, runIds, targets);
  if (!db.memory && roots.some((root) => !claimed.has(root))) return 'active';
  beforeDelete();
  deleteRows(db, caseId, runIds, targets);
  return 'erased';
}

function runIdsOf(db: Database.Database, caseId: string): string[] {
  return db.prepare('SELECT id FROM runs WHERE case_id = ?').pluck().all(caseId) as string[];
}

/** Every table that can hold data of a case, in deletion order (referencing tables first). */
function erasureTargets(db: Database.Database): ErasureTarget[] {
  const rows = db
    .prepare(
      `SELECT m.name AS tableName, p.name AS columnName FROM main.sqlite_master m
       JOIN pragma_table_info(m.name) p
       WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`,
    )
    .all() as Array<{ tableName: string; columnName: string }>;
  const columns = new Map<string, Set<string>>();
  for (const { tableName, columnName } of rows) {
    const set = columns.get(tableName) ?? new Set<string>();
    set.add(columnName);
    columns.set(tableName, set);
  }
  const targets: ErasureTarget[] = [];
  for (const [table, names] of columns) {
    const target = targetFor(table, names);
    if (target) targets.push(target);
  }
  return inDeletionOrder(db, targets);
}

function targetFor(table: string, columns: ReadonlySet<string>): ErasureTarget | undefined {
  const strict = table.startsWith('strict_v2_');
  const base = { table, strict, hasChildId: columns.has('child_id') };
  if (strict) {
    if (!columns.has('root_id')) throw new LegacyIsolationError();
    return { ...base, column: 'root_id' };
  }
  // Prototype evidence is refused by `assertErasable`; old durable rows cascade with their run.
  if (PROTOTYPE_PREFIXES.some((prefix) => table.startsWith(prefix))) return undefined;
  if (table === 'cases' || table === 'runs') return { ...base, column: 'id' };
  if (columns.has('case_id')) return { ...base, column: 'case_id' };
  if (columns.has('run_id')) return { ...base, column: 'run_id' };
  return undefined;
}

function inDeletionOrder(db: Database.Database, targets: ErasureTarget[]): ErasureTarget[] {
  const byName = new Map(targets.map((target) => [target.table, target]));
  const parents = new Map<string, Set<string>>();
  for (const { table } of targets) {
    const references = db
      .prepare('SELECT DISTINCT "table" FROM pragma_foreign_key_list(?)')
      .pluck()
      .all(table) as string[];
    parents.set(table, new Set(references.filter((name) => name !== table && byName.has(name))));
  }
  const ordered: ErasureTarget[] = [];
  const remaining = new Set(byName.keys());
  while (remaining.size) {
    // A table can go once no remaining table references it.
    const next = [...remaining].find(
      (table) => ![...remaining].some((other) => parents.get(other)!.has(table)),
    );
    if (!next) throw new Error('Case erasure found a foreign-key cycle');
    ordered.push(byName.get(next)!);
    remaining.delete(next);
  }
  return ordered;
}

function strictTargets(targets: readonly ErasureTarget[]): ErasureTarget[] {
  return targets.filter((target) => target.strict);
}

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Fail closed when the evidence of the case cannot be told apart from evidence of other runs. */
function assertErasable(
  db: Database.Database,
  runIds: readonly string[],
  targets: readonly ErasureTarget[],
): void {
  if (strictV2SchemaIsUnsafe(db) || hasPrototypeStrictRecords(db, runIds.length ? runIds : ['']))
    throw new LegacyIsolationError();
  if (hasAdoptedRun(db, runIds)) throw new LegacyIsolationError();
  const strict = strictTargets(targets);
  if (!strict.length || !runIds.length) return;
  const ids = strict.flatMap(({ table, hasChildId }) => [
    `SELECT root_id AS id FROM main.${quoted(table)}`,
    ...(hasChildId
      ? [`SELECT child_id FROM main.${quoted(table)} WHERE child_id IS NOT NULL`]
      : []),
  ]);
  const outside = db
    .prepare(
      `${RUN_FAMILY_CTE}, strict_ids(id) AS (${ids.join(' UNION ')})
       SELECT 1 FROM family JOIN strict_ids USING (id)
       WHERE id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`,
    )
    .get(JSON.stringify(runIds), JSON.stringify(runIds));
  const strayChild = strict
    .filter((target) => target.hasChildId)
    .some((target) =>
      db
        .prepare(
          `SELECT 1 FROM main.${quoted(target.table)} WHERE child_id IS NOT NULL
             AND (root_id IN (SELECT value FROM json_each(?)))
              != (child_id IN (SELECT value FROM json_each(?))) LIMIT 1`,
        )
        .get(JSON.stringify(runIds), JSON.stringify(runIds)),
    );
  if (outside || strayChild) throw new LegacyIsolationError();
}

/** A run of another case whose parent is in this case would cascade away with it. */
function hasAdoptedRun(db: Database.Database, runIds: readonly string[]): boolean {
  const runs = JSON.stringify(runIds);
  return !!db
    .prepare(
      `SELECT 1 FROM main.runs WHERE parent_run_id IN (SELECT value FROM json_each(?))
         AND id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`,
    )
    .get(runs, runs);
}

/**
 * A running run of the case. Prototype durable recovery errors a dead root and quiesces its claim
 * but leaves its children as they were, as evidence; such a child has no worker and is ignored.
 */
function hasRunningRun(db: Database.Database, caseId: string): boolean {
  const recovered = hasDurableRootsTable(db)
    ? `AND NOT EXISTS (SELECT 1 FROM main.runs p JOIN main.durable_roots d ON d.root_run_id = p.id
         WHERE p.id = r.parent_run_id AND p.parent_run_id IS NULL AND d.quiesced = 1
           AND p.status IN ('completed', 'stopped', 'stopped_at_cap', 'errored'))`
    : '';
  return !!db
    .prepare(`SELECT 1 FROM main.runs r WHERE r.case_id = ? AND r.status = 'running' ${recovered}`)
    .get(caseId);
}

function hasLiveRun(
  db: Database.Database,
  caseId: string,
  runIds: readonly string[],
  targets: readonly ErasureTarget[],
): boolean {
  if (hasRunningRun(db, caseId)) return true;
  if (!targets.some((target) => target.table === 'strict_v2_attempts')) return false;
  return !!db
    .prepare(
      `SELECT 1 FROM main.strict_v2_attempts
       WHERE root_id IN (SELECT value FROM json_each(?))
         AND state IN (SELECT value FROM json_each(?)) LIMIT 1`,
    )
    .get(JSON.stringify(runIds), JSON.stringify(LIVE_ATTEMPT_STATES));
}

function strictRootsOf(
  db: Database.Database,
  runIds: readonly string[],
  targets: readonly ErasureTarget[],
): string[] {
  if (!targets.some((target) => target.table === 'strict_v2_roots')) return [];
  return db
    .prepare(
      'SELECT root_id FROM main.strict_v2_roots WHERE root_id IN (SELECT value FROM json_each(?))',
    )
    .pluck()
    .all(JSON.stringify(runIds)) as string[];
}

function deleteRows(
  db: Database.Database,
  caseId: string,
  runIds: readonly string[],
  targets: readonly ErasureTarget[],
): void {
  const runs = JSON.stringify(runIds);
  const hasStrictRows = strictTargets(targets).some((target) =>
    db
      .prepare(
        `SELECT 1 FROM main.${quoted(target.table)}
         WHERE root_id IN (SELECT value FROM json_each(?)) LIMIT 1`,
      )
      .get(runs),
  );
  const suspended = hasStrictRows ? suspendDeleteGuards(db, strictTargets(targets)) : [];
  for (const { table, column } of targets) {
    const values = table === 'cases' || column === 'case_id' ? JSON.stringify([caseId]) : runs;
    db.prepare(
      `DELETE FROM main.${quoted(table)} WHERE ${quoted(column)} IN (SELECT value FROM json_each(?))`,
    ).run(values);
  }
  restoreDeleteGuards(db, suspended);
}

const BEFORE_DELETE =
  /^CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]+"|\S+)\s+BEFORE\s+DELETE\s+ON\s/i;

/**
 * Drop the append-only BEFORE DELETE triggers of the strict tables inside the caller's immediate
 * transaction. They come back byte for byte before commit, so no other connection or later
 * transaction ever sees them missing; a rollback restores them too.
 */
function suspendDeleteGuards(
  db: Database.Database,
  strict: readonly ErasureTarget[],
): Array<{ name: string; sql: string }> {
  if (!db.inTransaction) throw new Error('Case erasure requires a write transaction');
  const triggers = (
    db
      .prepare(
        `SELECT name, sql FROM main.sqlite_master
         WHERE type = 'trigger' AND sql IS NOT NULL
           AND tbl_name IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
      )
      .all(JSON.stringify(strict.map(({ table }) => table))) as Array<{
      name: string;
      sql: string;
    }>
  ).filter(({ sql }) => BEFORE_DELETE.test(sql));
  for (const { name } of triggers) db.exec(`DROP TRIGGER main.${quoted(name)}`);
  return triggers;
}

function restoreDeleteGuards(
  db: Database.Database,
  triggers: ReadonlyArray<{ name: string; sql: string }>,
): void {
  for (const { name, sql } of triggers) {
    db.exec(sql);
    const restored = db
      .prepare("SELECT sql FROM main.sqlite_master WHERE type = 'trigger' AND name = ?")
      .pluck()
      .get(name);
    if (restored !== sql) throw new Error('Case erasure could not restore a strict trigger');
  }
}
