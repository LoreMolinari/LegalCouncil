import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, openDb } from '../../src/db/connection.js';
import { getRunById } from '../../src/db/runs.js';
import { createCaseRecord } from '../../src/services/cases.js';
import { editDossier, finalizeCaseDossier } from '../../src/services/dossier.js';
import { createRunRecord, estimateRun } from '../../src/services/run-estimate.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { startProductionStrictV2ConfiguredLaunch } from '../../src/services/run-spawn.js';
import { setConfigValue } from '../../src/services/settings.js';

let directory: string;
let db: Database.Database;
const setup = { procedureId: 'civil_ordinary', nRuns: 1 };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
  for (const name of ['DEFAULT_PROVIDER', 'DEFAULT_MODEL', 'COST_CAP_MULTIPLIER'])
    vi.stubEnv(`LC_CONFIG_${name}`, undefined);
  directory = mkdtempSync(join(tmpdir(), 'lc-estimate-cap-'));
  db = openDb({ path: join(directory, 'test.db') });
  createCaseRecord(db, {
    id: 'case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  editDossier(db, 'case', { facts: 'Il convenuto non ha pagato le fatture.' });
  finalizeCaseDossier(db, 'case');
});

afterEach(() => {
  closeDb();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function configure(provider: string, model: string): void {
  setConfigValue(db, 'default_provider', provider);
  setConfigValue(db, 'default_model', model);
}

describe('suggested cap and the per-call reservation', () => {
  // gpt-6.1-sol reserves up to 300,000 input tokens at its highest frozen input rate
  // ($10 per million, a cache-write rate) plus 4,096 output tokens at $15 per million.
  const solCallBound = 3.06;

  it('suggests the estimate times the multiplier plus one per-call bound', () => {
    configure('openai', 'gpt-6.1-sol');
    const estimate = estimateRun(db, 'case', setup);
    expect(estimate.suggested_cap_usd).toBeGreaterThanOrEqual(
      estimate.cost_estimate_usd * 1.5 + solCallBound,
    );
    const run = createRunRecord(db, 'case', setup);
    expect(getRunById(db, run.id)?.cost_cap_usd).toBe(estimate.suggested_cap_usd);
  });

  it('refuses a cap below one per-call bound with a validation error', () => {
    configure('openai', 'gpt-6.1-sol');
    expect(() => createRunRecord(db, 'case', { ...setup, capUsd: 1 })).toThrow(
      expect.objectContaining({
        code: 'validation',
        message: expect.stringMatching(/at least 3\.07 USD.*one gpt-6\.1-sol call/),
      }),
    );
    expect(db.prepare('SELECT count(*) FROM runs').pluck().get()).toBe(0);
    expect(createRunRecord(db, 'case', { ...setup, capUsd: 3.07 }).cost_cap_usd).toBe(3.07);
  });

  it('applies the proxy estimate for a LiteLLM model and no floor for the mock provider', () => {
    configure('litellm', 'claude-sonnet-5-5');
    expect(() => createRunRecord(db, 'case', { ...setup, capUsd: 0.5 })).toThrow(
      expect.objectContaining({ code: 'validation' }),
    );
    configure('mock', 'mock');
    expect(createRunRecord(db, 'case', { ...setup, capUsd: 0.01 }).cost_cap_usd).toBe(0.01);
  });

  it('refuses at launch a stored cap below one bound of the model configured since', async () => {
    configure('mock', 'mock');
    const run = createRunRecord(db, 'case', { ...setup, capUsd: 1 });
    configure('openai', 'gpt-6.1-sol');
    await expect(
      startProductionStrictV2ConfiguredLaunch(
        db,
        run.id,
        { registry: new LaunchRegistry() },
        'openai',
      ),
    ).rejects.toMatchObject({
      code: 'validation',
      message: expect.stringMatching(/at least 3\.07 USD/),
    });
    expect(getRunById(db, run.id)?.status).toBe('pending');
  });

  it.each(['mock', 'openai/mock'])(
    'refuses a LiteLLM model %s that matches the free offline entry',
    (model) => {
      configure('litellm', model);
      const refusal = expect.objectContaining({
        code: 'precondition',
        message: expect.stringMatching(/LiteLLM model .*mock/),
      });
      expect(() => estimateRun(db, 'case', setup)).toThrow(refusal);
      expect(() => createRunRecord(db, 'case', { ...setup, capUsd: 100 })).toThrow(refusal);
      expect(db.prepare('SELECT count(*) FROM runs').pluck().get()).toBe(0);
      configure('litellm', 'openai/mockingbird');
      expect(estimateRun(db, 'case', setup).cost_estimate_usd).toBeGreaterThan(0);
    },
  );
});
