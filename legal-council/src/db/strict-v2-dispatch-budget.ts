import type Database from 'better-sqlite3';
import { assertStrictV2Transaction } from './strict-v2-connection.js';
import {
  validStrictV2DispatchBound,
  strictV2DispatchAmount,
  type StrictV2DispatchBound,
} from '../types/strict-v2-dispatch.js';

function assertBound(
  budget: { cap: number; spent: number },
  rootId: string,
  costGuard?: (rootId: string) => number | null,
  bound?: Readonly<StrictV2DispatchBound>,
): 'allowed' | 'cap_refused' {
  if (bound !== undefined && !validStrictV2DispatchBound(bound))
    throw new Error('Dispatch blocked: invalid bounded cost');
  const capExceeded =
    budget.spent >= budget.cap ||
    (bound !== undefined &&
      (strictV2DispatchAmount(bound) > budget.cap - budget.spent ||
        budget.spent + strictV2DispatchAmount(bound) > budget.cap));
  let guardExceeded = false;
  if (costGuard) {
    const remaining = costGuard(rootId);
    if (remaining === null || !Number.isFinite(remaining))
      throw new Error('Dispatch blocked: invalid cost guard');
    guardExceeded =
      remaining <= 0 || (bound !== undefined && strictV2DispatchAmount(bound) > remaining);
  }
  return capExceeded || guardExceeded ? 'cap_refused' : 'allowed';
}

export function strictV2PersistedCapRefuses(
  db: Database.Database,
  rootId: string,
  bound: Readonly<StrictV2DispatchBound>,
): boolean {
  return assertStrictV2DispatchBudget(db, rootId, undefined, bound) === 'cap_refused';
}

export function assertStrictV2DispatchBudget(
  db: Database.Database,
  rootId: string,
  costGuard?: (rootId: string) => number | null,
  bound?: Readonly<StrictV2DispatchBound>,
): 'allowed' | 'cap_refused' {
  assertStrictV2Transaction(db);
  const unresolved = db
    .prepare(
      `SELECT 1 FROM strict_v2_call_receipts dispatch
       WHERE dispatch.root_id = ? AND dispatch.phase = 'dispatch'
       AND NOT EXISTS (
         SELECT 1 FROM strict_v2_call_receipts success
         WHERE success.call_id = dispatch.call_id AND success.phase = 'success'
           AND success.root_id = dispatch.root_id
           AND success.generation = dispatch.generation
           AND success.child_id = dispatch.child_id
           AND success.turn_ordinal = dispatch.turn_ordinal
           AND success.actor_index = dispatch.actor_index
       )
       LIMIT 1`,
    )
    .get(rootId);
  if (unresolved) throw new Error('Dispatch blocked: unresolved durable dispatch');
  const budget = db
    .prepare(
      `SELECT r.full_cap AS cap,
      COALESCE(SUM(c.cost_usd), 0) AS spent,
      COUNT(CASE WHEN c.run_id IS NOT NULL AND (typeof(c.id) <> 'text' OR length(c.id) = 0 OR typeof(c.cost_usd) NOT IN ('real','integer') OR c.cost_usd < 0) THEN 1 END) AS invalid
      FROM strict_v2_roots r LEFT JOIN cost_events c ON c.run_id = r.root_id OR c.run_id IN
      (SELECT id FROM runs WHERE parent_run_id = r.root_id)
      WHERE r.root_id = ? GROUP BY r.root_id`,
    )
    .get(rootId) as { cap: number; spent: number; invalid: number } | undefined;
  if (
    !budget ||
    !Number.isFinite(budget.cap) ||
    budget.cap <= 0 ||
    !Number.isFinite(budget.spent) ||
    budget.invalid ||
    budget.spent < 0
  )
    throw new Error('Dispatch blocked: invalid ledger');
  return assertBound(budget, rootId, costGuard, bound);
}
