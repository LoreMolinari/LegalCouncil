import type Database from 'better-sqlite3';
import { sumRunningCapUnits, usdFromUnits, usdUnits } from './running-caps.js';

/** A new reservation would take the running root caps over the global budget. */
export class GlobalBudgetExceeded extends Error {
  constructor(
    readonly budgetUsd: number,
    readonly reservedUsd: number,
  ) {
    super('Global budget exceeded');
    this.name = 'GlobalBudgetExceeded';
  }
}

/**
 * Reads the effective global budget. Supplied by services and called inside the caller's
 * immediate write transaction, so the budget and the running caps are read under one lock.
 */
export type GlobalBudgetReader = (db: Database.Database) => number;

/**
 * The one global budget check: sum the full caps of running root runs and refuse when adding
 * `addedCapUsd` would exceed `budgetUsd`. It must run inside the caller's immediate write
 * transaction, together with the reservation it guards. The budget is resolved by the caller
 * (services); this layer never reads settings or the environment. Cap semantics match
 * `sumRunningCaps`: a cap is a finite number in [0, 1e100). An invalid budget or cap fails closed.
 * Returns the caps already reserved by running roots.
 */
export function assertWithinGlobalBudget(
  db: Database.Database,
  addedCapUsd: number,
  budgetUsd: number,
): number {
  if (!db.inTransaction) throw new Error('Global budget check requires a write transaction');
  if (typeof budgetUsd !== 'number' || !Number.isFinite(budgetUsd) || budgetUsd <= 0)
    throw new Error('Invalid global budget');
  if (
    typeof addedCapUsd !== 'number' ||
    !Number.isFinite(addedCapUsd) ||
    addedCapUsd < 0 ||
    addedCapUsd >= 1e100
  )
    throw new Error('Invalid reservation cap');
  const reserved = sumRunningCapUnits(db);
  const reservedUsd = usdFromUnits(reserved);
  if (reserved + usdUnits(addedCapUsd) > usdUnits(budgetUsd))
    throw new GlobalBudgetExceeded(budgetUsd, reservedUsd);
  return reservedUsd;
}
