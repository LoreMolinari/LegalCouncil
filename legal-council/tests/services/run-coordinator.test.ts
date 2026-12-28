import type { AgentCallParams } from '../../src/engine/providers/types.js';
/**
 * Interface of run-coordinator.ts: the ordering rules a caller can rely on.
 * createRunRecord (pending) comes before startLaunch; startLaunch refuses non-pending runs,
 * requires a finalized dossier, writes the '<run>-<n>' sub-run rows, and recovers orphans first.
 * A fake model and a temporary database; no network.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type Database from 'better-sqlite3';
import { openTestDb, closeDb, getRunById } from '../../src/db/index.js';
import * as workspace from '../../src/services/workspace.js';
import * as coordinator from '../../src/services/run-coordinator.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import type {
  RunCostEvent,
  RunModel,
  RunProgressEvent,
} from '../../src/services/run-coordinator.js';
import { listOutcomes } from '../../src/services/run-reads.js';
import { ServiceError } from '../../src/services/errors.js';
import { readConfig, resetConfigValue, setConfigValue } from '../../src/services/settings.js';
import { ENV_NAMES, storeProviderKey } from '../../src/services/credentials.js';
import { osKeychainStore, setKeyStore } from '../../src/engine/providers/keychain.js';
import { createLockedStore, createMemoryStore } from '../helpers/key-stores.js';
import { startLegacyLaunch } from '../helpers/legacy-launch.js';

// The keychain is an in-memory map, so the tests never touch the real one.
const keychain = new Map<string, string>();
const memoryStore = createMemoryStore(keychain);

/** A keychain that is locked: every call fails the way the default store reports it. */
const lockedStore = createLockedStore();

/** Record a key the way the service does: in the (memory) keychain and in the api_keys row. */
async function recordProviderKey(provider: string, key: string): Promise<void> {
  setKeyStore(memoryStore);
  await storeProviderKey(db, provider, key);
}

const SAMPLE = 'Con contratto del 15/01/2024 il convenuto non ha pagato le fatture. Art. 1453 c.c.';

function fakeModel(delayMs = 0): RunModel {
  return {
    async callAgent() {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return { content: 'Atto simulato.', isAiGenerated: true };
    },
    getName: () => 'fake-model',
    close: () => {},
  };
}

let db: Database.Database;

/** The launch registry of this test process: one owner, passed explicitly. */
const registry = new LaunchRegistry();

function finalizedCase(id: string): void {
  workspace.createCaseRecord(db, {
    id,
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  workspace.uploadDocument(db, id, {
    filename: 'atto.txt',
    data: Buffer.from(SAMPLE),
    side: 'attore',
    classification: 'claim',
  });
}

beforeAll(async () => {
  db = openTestDb();
  setConfigValue(db, 'global_budget_usd', '10000');
  finalizedCase('coord-case');
  await workspace.draftDossierLocally(db, 'coord-case');
  workspace.finalizeCaseDossier(db, 'coord-case');
});

afterAll(() => {
  closeDb();
});

describe('run-coordinator interface', () => {
  it('refuses to launch a run that is not pending', async () => {
    const run = coordinator.createRunRecord(db, 'coord-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    const outcome = await (
      await startLegacyLaunch(db, run.id, { registry, provider: fakeModel(), capUsd: 1000 })
    ).done;
    expect(outcome.status).toBe('completed');

    await expect(
      startLegacyLaunch(db, run.id, { registry, provider: fakeModel(), capUsd: 1000 }),
    ).rejects.toThrow(
      new ServiceError('conflict', `Run ${run.id} is completed; only pending runs can be launched`),
    );
    expect(getRunById(db, run.id)?.status).toBe('completed');
  });

  it('refuses to launch a run that does not exist', async () => {
    await expect(
      startLegacyLaunch(db, 'run-missing', { registry, provider: fakeModel() }),
    ).rejects.toThrow(/Run not found: run-missing/);
  });

  it('creates a pending run only for a finalized dossier', () => {
    workspace.createCaseRecord(db, {
      id: 'coord-draft',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    expect(() =>
      coordinator.createRunRecord(db, 'coord-draft', { procedureId: 'civil_ordinary', nRuns: 1 }),
    ).toThrow(/must be finalized/);
  });

  it('leaves no running record when pending setup cannot be saved', () => {
    const reject = `ON runs WHEN NEW.status = 'pending'
      BEGIN SELECT RAISE(ABORT, 'pending setup rejected'); END;`;
    db.exec(`CREATE TEMP TRIGGER reject_insert BEFORE INSERT ${reject}
      CREATE TEMP TRIGGER reject_update BEFORE UPDATE ${reject}`);
    const list = () =>
      db.prepare('SELECT id, status FROM runs WHERE case_id = ? ORDER BY id').all('coord-case');
    const before = list();
    try {
      expect(() =>
        coordinator.createRunRecord(db, 'coord-case', {
          procedureId: 'civil_ordinary',
          nRuns: 1,
        }),
      ).toThrow('pending setup rejected');
      expect(list()).toEqual(before);
    } finally {
      db.exec('DROP TRIGGER reject_insert; DROP TRIGGER reject_update');
    }
  });

  it('writes one running sub-run row per simulated sub-run before the launch finishes', async () => {
    const run = coordinator.createRunRecord(db, 'coord-case', {
      procedureId: 'civil_ordinary',
      nRuns: 2,
      capUsd: 1000,
    });
    expect(run.status).toBe('pending');
    const handle = await startLegacyLaunch(db, run.id, {
      registry,
      provider: fakeModel(10),
      capUsd: 1000,
      maxConcurrency: 1,
    });
    expect(registry.has(run.id)).toBe(true);
    expect(getRunById(db, `${run.id}-1`)?.parent_run_id).toBe(run.id);
    expect(getRunById(db, `${run.id}-2`)?.status).toBe('running');
    handle.stop();
    await handle.done;
    expect(registry.has(run.id)).toBe(false);
  });

  it('recovers orphaned runs as part of a launch', async () => {
    db.prepare(
      "INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json, status, owner_pid, cost_cap_usd) VALUES ('coord-orphan', 'coord-case', 'civil_ordinary', '1', 1, '[]', 'running', ?, 5)",
    ).run(2147483640);
    const run = coordinator.createRunRecord(db, 'coord-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    await (
      await startLegacyLaunch(db, run.id, { registry, provider: fakeModel(), capUsd: 1000 })
    ).done;
    expect(getRunById(db, 'coord-orphan')?.status).toBe('errored');
  });

  it('refuses to stop a run that is not active in this process', () => {
    expect(() => coordinator.requestStop(registry, 'run-idle')).toThrow(
      new ServiceError('conflict', 'Run run-idle is not active in this process'),
    );
  });

  it('passes every field of the model call, the reply and the engine events across the boundary', async () => {
    const calls: AgentCallParams[] = [];
    const costs: RunCostEvent[] = [];
    const progress: RunProgressEvent[] = [];
    const model: RunModel = {
      async callAgent(call) {
        calls.push(call);
        return {
          content: 'Atto simulato.',
          isAiGenerated: true,
          tokens: { input: 10, output: 5, total: 15 },
          costUsd: 0.25,
        };
      },
      getName: () => 'priced-model',
      close: () => {},
    };
    const run = coordinator.createRunRecord(db, 'coord-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    await (
      await startLegacyLaunch(db, run.id, {
        registry,
        provider: model,
        capUsd: 1000,
        onCost: (event) => costs.push(event),
        onProgress: (event) => progress.push(event),
      })
    ).done;

    expect(Object.keys(calls[0]).sort()).toEqual(
      expect.arrayContaining(['prompt', 'role', 'tier']),
    );
    expect(costs[0]).toEqual({
      timestamp: expect.any(String),
      provider: 'priced-model',
      model: 'priced-model',
      cost_usd: 0.25,
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
    });
    expect(
      progress.some(
        (event) =>
          event.type === 'turn_start' &&
          event.run_id === `${run.id}-1` &&
          typeof event.turn_act === 'string',
      ),
    ).toBe(true);
  });

  it('stores the normalized outcome of each sub-run in British spelling', async () => {
    const model: RunModel = {
      async callAgent(call) {
        const ruling =
          'Fatti:\nIl caso.\nDispositivo:\nAccoglie la domanda e condanna la convenuta al risarcimento.';
        return {
          content: call.role === 'giudice' ? ruling : 'Atto simulato.',
          isAiGenerated: true,
        };
      },
      getName: () => 'fake-model',
      close: () => {},
    };
    const run = coordinator.createRunRecord(db, 'coord-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    await (
      await startLegacyLaunch(db, run.id, { registry, provider: model, capUsd: 1000 })
    ).done;
    expect(listOutcomes(db, run.id).map((outcome) => outcome.normalized_outcome)).toEqual([
      'favourable',
    ]);
  });

  // The three tests below refuse before the engine starts: none reaches a provider call.
  it("primes the run provider's keys before the launch checks", async () => {
    const envName = ENV_NAMES['anthropic'];
    const savedEnv = process.env[envName];
    const savedProvider = readConfig(db).default_provider.value;
    const savedModel = readConfig(db).default_model.value;
    delete process.env[envName];
    try {
      await recordProviderKey('anthropic', 'sk-ant-primed-before-checks');
      setConfigValue(db, 'default_provider', 'anthropic');
      setConfigValue(db, 'default_model', 'claude-regression');
      const run = coordinator.createRunRecord(db, 'coord-case', {
        procedureId: 'civil_ordinary',
        nRuns: 1,
        capUsd: 1000,
      });
      setKeyStore(lockedStore);

      await expect(coordinator.startLaunch(db, run.id, { registry })).rejects.toThrow(
        /Could not read the OS keychain for anthropic/,
      );
      expect(getRunById(db, run.id)?.status).toBe('pending');
    } finally {
      setKeyStore(osKeychainStore);
      setConfigValue(db, 'default_provider', savedProvider);
      setConfigValue(db, 'default_model', savedModel);
      if (savedEnv === undefined) delete process.env[envName];
      else process.env[envName] = savedEnv;
    }
  });

  it('a locked keychain entry for another provider is a warning, not a failure', async () => {
    const openaiEnv = ENV_NAMES['openai'];
    const anthropicEnv = ENV_NAMES['anthropic'];
    const savedOpenai = process.env[openaiEnv];
    const savedAnthropic = process.env[anthropicEnv];
    const savedProvider = readConfig(db).default_provider.value;
    const savedModel = readConfig(db).default_model.value;
    delete process.env[openaiEnv];
    delete process.env[anthropicEnv];
    const logs: string[] = [];
    try {
      await recordProviderKey('anthropic', 'sk-ant-locked-but-not-needed');
      setConfigValue(db, 'default_provider', 'openai');
      setConfigValue(db, 'default_model', 'gpt-regression');
      const run = coordinator.createRunRecord(db, 'coord-case', {
        procedureId: 'civil_ordinary',
        nRuns: 1,
        capUsd: 1000,
      });
      setKeyStore(lockedStore);

      const failure = await coordinator
        .startLaunch(db, run.id, { registry }, (msg) => logs.push(msg))
        .catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(ServiceError);
      expect((failure as Error).message).toMatch(/No openai key is configured/);
      expect((failure as Error).message).not.toMatch(/keychain/);
      expect(logs.join('\n')).toContain('Could not read the OS keychain for anthropic');
      expect(getRunById(db, run.id)?.status).toBe('pending');
    } finally {
      setKeyStore(osKeychainStore);
      setConfigValue(db, 'default_provider', savedProvider);
      setConfigValue(db, 'default_model', savedModel);
      if (savedOpenai === undefined) delete process.env[openaiEnv];
      else process.env[openaiEnv] = savedOpenai;
      if (savedAnthropic === undefined) delete process.env[anthropicEnv];
      else process.env[anthropicEnv] = savedAnthropic;
    }
  });

  it('priming and the model come from one settings reading', async () => {
    const envName = ENV_NAMES['anthropic'];
    const savedEnv = process.env[envName];
    const savedProvider = readConfig(db).default_provider.value;
    const savedModel = readConfig(db).default_model.value;
    delete process.env[envName];
    try {
      await recordProviderKey('anthropic', 'sk-ant-same-reading');
      setConfigValue(db, 'default_provider', 'anthropic');
      resetConfigValue(db, 'default_model');
      const run = coordinator.createRunRecord(db, 'coord-case', {
        procedureId: 'civil_ordinary',
        nRuns: 1,
        capUsd: 1000,
      });

      await expect(coordinator.startLaunch(db, run.id, { registry })).rejects.toThrow(
        /No model is selected/,
      );
      // Priming ran for the sampled provider before the model check refused the launch.
      expect(process.env[envName]).toBe('sk-ant-same-reading');
    } finally {
      setKeyStore(osKeychainStore);
      setConfigValue(db, 'default_provider', savedProvider);
      setConfigValue(db, 'default_model', savedModel);
      if (savedEnv === undefined) delete process.env[envName];
      else process.env[envName] = savedEnv;
    }
  });

  it('start, stop-all, start again on one registry in one process', async () => {
    const run1 = coordinator.createRunRecord(db, 'coord-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    const handle1 = await startLegacyLaunch(db, run1.id, {
      registry,
      provider: fakeModel(),
      capUsd: 1000,
    });
    expect(registry.has(run1.id)).toBe(true);

    // Stop everything in the registry; it resets, so the next launch can start.
    await coordinator.stopAllLaunches(registry, 30_000);
    await handle1.done;
    expect(registry.has(run1.id)).toBe(false);

    // Start another run in the same registry after the stop.
    const run2 = coordinator.createRunRecord(db, 'coord-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    const handle2 = await startLegacyLaunch(db, run2.id, {
      registry,
      provider: fakeModel(),
      capUsd: 1000,
    });
    expect(registry.has(run2.id)).toBe(true);
    handle2.stop();
    await handle2.done;
    expect(registry.has(run2.id)).toBe(false);
  });
});
