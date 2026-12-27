import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GlobalBudgetExceeded,
  assertWithinGlobalBudget,
} from '../../src/db/global-budget-check.js';
import { closeDb } from '../../src/db/index.js';
import { setConfigValue } from '../../src/services/settings.js';
import { freshTestDb } from '../helpers/db-fixtures.js';

let db: Database.Database;

function runningRoot(id: string, cap: number, status = 'running', parent: string | null = null) {
  db.prepare(
    'INSERT INTO runs (id, case_id, status, cost_cap_usd, parent_run_id) VALUES (?, ?, ?, ?, ?)',
  ).run(id, 'case', status, cap, parent);
}

function check(cap: number, budget: number): number {
  return db.transaction(() => assertWithinGlobalBudget(db, cap, budget)).immediate();
}

beforeEach(() => {
  db = freshTestDb();
  db.pragma('foreign_keys = OFF');
});

afterEach(() => {
  closeDb();
});

describe('assertWithinGlobalBudget', () => {
  it('sums only running root caps and admits the exact boundary', () => {
    runningRoot('a', 2);
    runningRoot('b', 3);
    runningRoot('done', 50, 'completed');
    runningRoot('a-1', 50, 'running', 'a');
    expect(check(5, 10)).toBe(5);
  });

  it('admits a fractional cap at the exact decimal boundary without admitting more', () => {
    runningRoot('a', 0.1);
    expect(check(0.2, 0.3)).toBe(0.1);
    expect(() => check(0.20000000000000004, 0.3)).toThrow(GlobalBudgetExceeded);
  });

  it('allows setting a budget equal to the decimal sum already reserved', () => {
    runningRoot('a', 0.1);
    runningRoot('b', 0.2);
    expect(setConfigValue(db, 'global_budget_usd', '0.3')).toBe('0.3');
    expect(() => setConfigValue(db, 'global_budget_usd', '0.29999999999999993')).toThrow();
  });

  it('refuses a cap over the remaining budget with the reserved amount', () => {
    runningRoot('a', 4);
    let error: unknown;
    try {
      check(7, 10);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(GlobalBudgetExceeded);
    expect(error).toMatchObject({
      budgetUsd: 10,
      reservedUsd: 4,
      message: 'Global budget exceeded',
    });
  });

  it('accepts a zero cap, new or already running, as sumRunningCaps does', () => {
    runningRoot('zero', 0);
    expect(check(0, 1)).toBe(0);
    expect(check(1, 1)).toBe(0);
  });

  it.each([Number.NaN, 0, -1, Number.POSITIVE_INFINITY])(
    'fails closed on an invalid budget (%s) instead of skipping the check',
    (budget) => {
      expect(() => check(1, budget)).toThrow(/^Invalid global budget$/);
    },
  );

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY, 1e100])(
    'rejects an invalid new cap (%s)',
    (cap) => {
      expect(() => check(cap, 10)).toThrow(/Invalid reservation cap/);
    },
  );

  it('rejects an invalid running reservation', () => {
    runningRoot('bad', -1);
    expect(() => check(1, 10)).toThrow(/Invalid running root reservation/);
  });

  it('refuses to run outside a transaction', () => {
    expect(() => assertWithinGlobalBudget(db, 1, 10)).toThrow(/write transaction/);
  });
});
