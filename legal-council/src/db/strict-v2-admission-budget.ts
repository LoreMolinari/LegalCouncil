import type Database from 'better-sqlite3';
import { GlobalBudgetExceeded, type GlobalBudgetReader } from './global-budget-check.js';
import { reserveStrictV2ResumeCap } from './strict-v2-reservation.js';

export class ExperimentalBudgetExceeded extends Error {}

/** A services-supplied budget reader wrote to the database. */
class StrictV2BudgetReaderChangedDatabase extends Error {}

function totalChanges(db: Database.Database): number {
  return (db.prepare('SELECT total_changes() AS changes').get() as { changes: number }).changes;
}

export function checkAdmissionPrecondition(
  db: Database.Database,
  precondition: ((db: Database.Database) => void) | undefined,
): void {
  if (!precondition) return;
  const before = totalChanges(db);
  precondition(db);
  if (totalChanges(db) !== before)
    throw new Error('Strict v2 admission precondition changed the database');
}

/**
 * Call the services-supplied budget reader under the caller's transaction. The db layer does
 * not resolve settings or the environment itself. A reader that writes is refused, even when
 * it also throws, so the caller's transaction rolls the write back.
 */
export function readStrictV2Budget(db: Database.Database, readBudget: GlobalBudgetReader): number {
  const before = totalChanges(db);
  let result: { budget: number } | { error: unknown };
  try {
    result = { budget: readBudget(db) };
  } catch (error) {
    result = { error };
  }
  if (totalChanges(db) !== before)
    throw new StrictV2BudgetReaderChangedDatabase('Strict v2 budget reader changed the database');
  if ('error' in result) throw result.error;
  return result.budget;
}

export function reserveExperimentalStrictV2Cap(
  db: Database.Database,
  rootId: string,
  capUsd: number,
  budget: number,
  retained: boolean,
): void {
  try {
    reserveStrictV2ResumeCap(db, rootId, capUsd, budget, retained);
  } catch (error) {
    if (error instanceof GlobalBudgetExceeded) throw new ExperimentalBudgetExceeded();
    throw error;
  }
}

/** The budget bound into a preview token: null when the reader fails; a reader that writes throws. */
export function previewStrictV2Budget(
  db: Database.Database,
  readBudget: GlobalBudgetReader,
): number | null {
  try {
    return readStrictV2Budget(db, readBudget);
  } catch (error) {
    if (error instanceof StrictV2BudgetReaderChangedDatabase) throw error;
    return null;
  }
}
