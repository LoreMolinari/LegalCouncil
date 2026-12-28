/**
 * LC_CONFIG_COST_CAP_MULTIPLIER: the value settings show is the value estimates use. An invalid
 * environment value is ignored rather than shown, and GET /settings still answers.
 */

import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, openTestDb } from '../../src/db/index.js';
import { readConfig, setConfigValue, settingsView } from '../../src/services/settings.js';

describe('LC_CONFIG_COST_CAP_MULTIPLIER', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openTestDb();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    closeDb();
  });

  it('uses a valid value, trimmed', () => {
    vi.stubEnv('LC_CONFIG_COST_CAP_MULTIPLIER', ' 2 ');
    expect(readConfig(db).cost_cap_multiplier).toEqual({ value: '2', source: 'environment' });
  });

  it.each(['abc', '2abc', '1e1', '0', '11', ''])(
    'ignores the invalid value %j and shows the value estimates use',
    (raw) => {
      setConfigValue(db, 'cost_cap_multiplier', '3');
      vi.stubEnv('LC_CONFIG_COST_CAP_MULTIPLIER', raw);
      expect(readConfig(db).cost_cap_multiplier).toEqual({ value: '3', source: 'stored' });
      expect(settingsView(db).config.cost_cap_multiplier).toBe('3');
    },
  );
});
