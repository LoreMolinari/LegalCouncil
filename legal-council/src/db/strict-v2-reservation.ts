import type Database from 'better-sqlite3';
import { assertWithinGlobalBudget } from './global-budget-check.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';
import { strictV2ReservationReleased } from './strict-v2-root-event.js';

interface Reservation {
  budgetUsd: number;
  reservedUsd: number;
  addedUsd: number;
}

function positiveAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1e100;
}

/**
 * Reserve an errored strict root's full lifetime cap inside the caller's owned transaction.
 * An explicitly retained running reservation is counted once and is never released here.
 * This is only an accounting primitive: it does not validate history, authenticate approval,
 * establish a worker, or authorize a new generation. All those writes must share this transaction.
 *
 * `budgetUsd` must be independently sampled under the lock. All launchers and configuration
 * writers must share an authoritative budget before this primitive can support production.
 */
export function reserveStrictV2ResumeCap(
  db: Database.Database,
  rootId: string,
  approvedCapUsd: number,
  budgetUsd: number,
  retainRunning = false,
): Reservation {
  assertStrictV2Transaction(db);
  if (
    typeof rootId !== 'string' ||
    !rootId ||
    rootId.length > 512 ||
    !positiveAmount(approvedCapUsd) ||
    !positiveAmount(budgetUsd)
  )
    throw new Error('Invalid strict v2 reservation');
  // A released root already counts its full cap as spent; it must never run again.
  if (strictV2ReservationReleased(db, rootId))
    throw new Error('Strict v2 reservation was released');

  const root = db
    .prepare(
      `SELECT run.status, run.parent_run_id AS parentId, run.cost_cap_usd AS runCap,
              strict.full_cap AS strictCap
       FROM main.runs AS run JOIN main.strict_v2_roots AS strict ON strict.root_id = run.id
       WHERE run.id = ?`,
    )
    .get(rootId) as
    { status: string; parentId: string | null; runCap: number; strictCap: number } | undefined;
  if (
    !root ||
    root.parentId !== null ||
    (root.status !== 'errored' && !(retainRunning && root.status === 'running')) ||
    root.runCap !== approvedCapUsd ||
    root.strictCap !== approvedCapUsd
  )
    throw new Error('Strict v2 reservation root conflict');

  const addedUsd = root.status === 'running' ? 0 : approvedCapUsd;
  const reservedUsd = assertWithinGlobalBudget(db, addedUsd, budgetUsd);

  if (root.status === 'running') return { budgetUsd, reservedUsd, addedUsd };
  const changed = db
    .prepare(
      `UPDATE main.runs SET status = 'running', completed_at = NULL, error_message = NULL
       WHERE id = ? AND parent_run_id IS NULL AND status = 'errored' AND cost_cap_usd = ?`,
    )
    .run(rootId, approvedCapUsd);
  if (changed.changes !== 1) throw new Error('Strict v2 reservation root conflict');
  return { budgetUsd, reservedUsd, addedUsd };
}
