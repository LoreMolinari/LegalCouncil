import { afterEach, describe, expect, it } from 'vitest';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import { setAppState } from '../../src/db/app-state.js';
import { readStrictV2AdmissionBudget as strictV2AdmissionBudget } from '../../src/services/global-budget.js';
import {
  readConfig,
  resetConfigValue,
  setConfigValue,
  setConfigValues,
} from '../../src/services/settings.js';

const originalBudget = process.env.LC_CONFIG_GLOBAL_BUDGET_USD;

afterEach(() => {
  if (originalBudget === undefined) delete process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
  else process.env.LC_CONFIG_GLOBAL_BUDGET_USD = originalBudget;
});

describe('global budget settings', () => {
  it.each([
    ['16', 16],
    [' 2.50 ', 2.5],
    ['.25', 0.25],
    ['10.', 10],
    ['+2.5', 2.5],
    ['2e1', 20],
    ['1E-2', 0.01],
  ])('reads decimal budget %s consistently in settings and strict admission', (value, amount) => {
    const { db } = strictV2InitialFixture();
    try {
      delete process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
      setAppState(db, 'config.global_budget_usd', value);
      expect(Number(readConfig(db).global_budget_usd.value)).toBe(amount);
      expect(strictV2AdmissionBudget(db)).toBe(amount);
      setAppState(db, 'config.global_budget_usd', '100');
      process.env.LC_CONFIG_GLOBAL_BUDGET_USD = value;
      expect(Number(readConfig(db).global_budget_usd.value)).toBe(amount);
      expect(strictV2AdmissionBudget(db)).toBe(amount);
    } finally {
      db.close();
    }
  });

  it.each([null, 10, {}, []])('rejects non-string stored budgets: %s', (value) => {
    const { db } = strictV2InitialFixture();
    try {
      delete process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
      setAppState(db, 'config.global_budget_usd', value);
      expect(() => readConfig(db)).toThrow(/Invalid global budget/);
      expect(() => strictV2AdmissionBudget(db)).toThrow(/Invalid strict v2 global budget/);
    } finally {
      db.close();
    }
  });

  it.each([
    '0x10',
    '0b10',
    '0o10',
    '1garbage',
    '',
    '  ',
    '0',
    '-1',
    'Infinity',
    'NaN',
    '1e309',
    '10001',
  ])('rejects invalid budget %s in settings and strict admission', (value) => {
    const { db } = strictV2InitialFixture();
    try {
      delete process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
      expect(() => setConfigValue(db, 'global_budget_usd', value)).toThrow(/Invalid global budget/);
      setAppState(db, 'config.global_budget_usd', value);
      expect(() => readConfig(db)).toThrow(/Invalid global budget/);
      expect(() => strictV2AdmissionBudget(db)).toThrow(/Invalid strict v2 global budget/);
      setAppState(db, 'config.global_budget_usd', '100');
      process.env.LC_CONFIG_GLOBAL_BUDGET_USD = value;
      expect(() => readConfig(db)).toThrow(/Invalid global budget/);
      expect(() => strictV2AdmissionBudget(db)).toThrow(/Invalid strict v2 global budget/);
    } finally {
      db.close();
    }
  });

  it('uses the stored budget as a ceiling on environment overrides', () => {
    const { db } = strictV2InitialFixture();
    try {
      setConfigValue(db, 'global_budget_usd', '10');
      process.env.LC_CONFIG_GLOBAL_BUDGET_USD = '100';
      expect(readConfig(db).global_budget_usd).toEqual({ value: '10', source: 'stored' });
      process.env.LC_CONFIG_GLOBAL_BUDGET_USD = '5';
      expect(readConfig(db).global_budget_usd).toEqual({ value: '5', source: 'environment' });
      process.env.LC_CONFIG_GLOBAL_BUDGET_USD = '5garbage';
      expect(() => readConfig(db)).toThrow(/Invalid global budget/);
      expect(() => setConfigValue(db, 'global_budget_usd', '3garbage')).toThrow(
        /Invalid global budget/,
      );
    } finally {
      db.close();
    }
  });

  it('rejects lowering the budget below running root caps and rolls back bulk changes', () => {
    const { db } = strictV2InitialFixture();
    try {
      setConfigValues(db, [
        ['global_budget_usd', '100'],
        ['cost_cap_multiplier', '2'],
      ]);
      expect(() =>
        setConfigValues(db, [
          ['cost_cap_multiplier', '3'],
          ['global_budget_usd', '1'],
        ]),
      ).toThrow(/cannot be lower/);
      expect(readConfig(db).cost_cap_multiplier.value).toBe('2');
      expect(readConfig(db).global_budget_usd.value).toBe('100');
      db.prepare("UPDATE runs SET cost_cap_usd = 60 WHERE id = 'root'").run();
      expect(() => resetConfigValue(db, 'global_budget_usd')).toThrow(/cannot be lower/);
      expect(() => resetConfigValue(db)).toThrow(/cannot be lower/);
      expect(readConfig(db).cost_cap_multiplier.value).toBe('2');
      expect(readConfig(db).global_budget_usd.value).toBe('100');
      setConfigValue(db, 'global_budget_usd', '60');
      expect(readConfig(db).global_budget_usd.value).toBe('60');
    } finally {
      db.close();
    }
  });

  it('refuses budget changes when an invalid root cap could hide a reservation', () => {
    const { db } = strictV2InitialFixture();
    try {
      db.prepare(
        "INSERT INTO runs (id, case_id, status, cost_cap_usd) VALUES ('invalid', 'case', 'running', -2)",
      ).run();
      expect(() => setConfigValue(db, 'global_budget_usd', '1')).toThrow(
        /Invalid running root reservation/,
      );
      expect(readConfig(db).global_budget_usd.value).toBe('50');
    } finally {
      db.close();
    }
  });
});
