import type Database from 'better-sqlite3';
import { parseGlobalBudget } from '../types/global-budget.js';
import { readConfig } from './settings.js';

/**
 * The strict v2 admission budget reader passed to the db layer: the stored value (or the
 * default), lowered by a valid `LC_CONFIG_GLOBAL_BUDGET_USD` override. Invalid stored or
 * override values fail closed. The db layer calls it inside its immediate transaction, so the
 * budget and the running caps are read under one lock.
 */
export function readStrictV2AdmissionBudget(db: Database.Database): number {
  try {
    return parseGlobalBudget(readConfig(db).global_budget_usd.value);
  } catch {
    throw new Error('Invalid strict v2 global budget');
  }
}
