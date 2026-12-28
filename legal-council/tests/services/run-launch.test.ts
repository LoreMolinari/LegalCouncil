/**
 * The three launch steps, each on its own:
 *   validateLaunch            every refusal, before any write
 *   reserveAndCreateChildren  global budget, sub-run rows, running status, one transaction
 *   spawnRun                  orchestrator in the background, registry lifecycle
 * A fake model and a temporary database; no network.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { openTestDb, closeDb, getRunById } from '../../src/db/index.js';
import { finishRun } from '../../src/db/runs.js';
import * as workspace from '../../src/services/workspace.js';
import * as coordinator from '../../src/services/run-coordinator.js';
import { validateLaunch } from '../../src/services/run-launch.js';
import { reserveAndCreateChildren } from '../../src/services/legacy-run-launch.js';
import { spawnRun } from '../../src/services/legacy-run-spawn.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import type { RunModel } from '../../src/services/run-providers.js';
import { setConfigValue } from '../../src/services/settings.js';
import { setAppState } from '../../src/db/app-state.js';
import { ServiceError } from '../../src/services/errors.js';
import { startLegacyLaunch } from '../helpers/legacy-launch.js';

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

const noLog = () => {};
let db: Database.Database;

/** The launch registry of this test process: one owner, passed explicitly. */
const registry = new LaunchRegistry();

function childCount(runId: string): number {
  return (
    db.prepare('SELECT COUNT(*) AS n FROM runs WHERE parent_run_id = ?').get(runId) as { n: number }
  ).n;
}

function totalRuns(): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n;
}

function pendingRun(nRuns = 1, capUsd = 1000): string {
  return coordinator.createRunRecord(db, 'launch-case', {
    procedureId: 'civil_ordinary',
    nRuns,
    capUsd,
  }).id;
}

beforeAll(async () => {
  db = openTestDb();
  setConfigValue(db, 'global_budget_usd', '10000');
  workspace.createCaseRecord(db, {
    id: 'launch-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  workspace.uploadDocument(db, 'launch-case', {
    filename: 'atto.txt',
    data: Buffer.from(SAMPLE),
    side: 'attore',
    classification: 'claim',
  });
  await workspace.draftDossierLocally(db, 'launch-case');
  workspace.finalizeCaseDossier(db, 'launch-case');
});

afterAll(() => {
  closeDb();
});

beforeEach(() => {
  setConfigValue(db, 'global_budget_usd', '10000');
});

describe('validateLaunch refuses before any write', () => {
  it('an unknown run is not found and nothing is written', async () => {
    const before = totalRuns();
    await expect(
      validateLaunch(db, 'run-missing', { registry, provider: fakeModel() }, noLog),
    ).rejects.toThrow(new ServiceError('not_found', 'Run not found: run-missing'));
    expect(totalRuns()).toBe(before);
  });

  it('a run that is not pending is a conflict and keeps its status', async () => {
    const id = pendingRun();
    db.prepare("UPDATE runs SET status = 'errored' WHERE id = ?").run(id);
    await expect(
      validateLaunch(db, id, { registry, provider: fakeModel() }, noLog),
    ).rejects.toThrow(/is errored; only pending runs can be launched/);
    expect(getRunById(db, id)?.status).toBe('errored');
    expect(childCount(id)).toBe(0);
  });

  it('a cap outside the allowed range is refused and the run stays pending', async () => {
    const id = pendingRun();
    await expect(
      validateLaunch(db, id, { registry, provider: fakeModel(), capUsd: -5 }, noLog),
    ).rejects.toThrow(/cost_cap_usd must be a positive number/);
    expect(getRunById(db, id)?.status).toBe('pending');
    expect(childCount(id)).toBe(0);
  });

  it('a stored run with axes an earlier build accepted still launches if they are well formed', async () => {
    const id = pendingRun();
    const axes = JSON.parse(getRunById(db, id)!.axes_json) as Array<Record<string, unknown>>;
    axes[0].prompt_fragment = 'x'.repeat(5_000);
    db.prepare('UPDATE runs SET axes_json = ? WHERE id = ?').run(JSON.stringify(axes), id);
    expect(coordinator.estimatePendingRun(db, id).cost_estimate_usd).toBeGreaterThan(0);
    const launch = await validateLaunch(db, id, { registry, provider: fakeModel() }, noLog);
    expect(launch.axes).toEqual(axes);
  });

  it('a stored run with malformed axes is refused with a clear message and stays pending', async () => {
    const id = pendingRun();
    const axes = JSON.parse(getRunById(db, id)!.axes_json) as Array<Record<string, unknown>>;
    db.prepare('UPDATE runs SET axes_json = ? WHERE id = ?').run(
      JSON.stringify([axes[0], { ...axes[0] }]),
      id,
    );
    const refusal = expect.objectContaining({
      code: 'precondition',
      message: expect.stringMatching(/axes\[1\].*may be damaged/),
    });
    expect(() => coordinator.estimatePendingRun(db, id)).toThrow(refusal);
    await expect(
      validateLaunch(db, id, { registry, provider: fakeModel() }, noLog),
    ).rejects.toThrow(refusal);
    expect(getRunById(db, id)?.status).toBe('pending');
    expect(childCount(id)).toBe(0);
  });

  it('a valid run yields everything the later steps need, still without writes', async () => {
    const id = pendingRun(2);
    const launch = await validateLaunch(
      db,
      id,
      { registry, provider: fakeModel(), capUsd: 500 },
      noLog,
    );
    expect(launch.cap).toBe(500);
    expect(launch.procedure.id).toBe('civil_ordinary');
    expect(launch.run.n_runs).toBe(2);
    expect(getRunById(db, id)?.status).toBe('pending');
    expect(childCount(id)).toBe(0);
  });
});

describe('reserveAndCreateChildren reserves the budget in one transaction', () => {
  it('applies decimal scientific notation consistently when reserving a launch', async () => {
    const id = pendingRun(1, 10);
    const launch = await validateLaunch(db, id, { registry, provider: fakeModel() }, noLog);
    setConfigValue(db, 'global_budget_usd', '1e1');
    try {
      reserveAndCreateChildren(db, id, launch);
      expect(getRunById(db, id)?.status).toBe('running');
      expect(getRunById(db, id)?.cost_cap_usd).toBe(10);
    } finally {
      finishRun(db, id, 'stopped', null, []);
      setConfigValue(db, 'global_budget_usd', '10000');
    }
  });

  it('fails closed on an invalid stored budget without reserving', async () => {
    const id = pendingRun(1, 10);
    const launch = await validateLaunch(db, id, { registry, provider: fakeModel() }, noLog);
    setAppState(db, 'config.global_budget_usd', '0x10');
    try {
      expect(() => reserveAndCreateChildren(db, id, launch)).toThrow(/Invalid global budget/);
      expect(getRunById(db, id)?.status).toBe('pending');
      expect(childCount(id)).toBe(0);
    } finally {
      setConfigValue(db, 'global_budget_usd', '10000');
    }
  });

  it('refuses a cap that would exceed the global budget, writing nothing', async () => {
    const id = pendingRun(2, 1000);
    const launch = await validateLaunch(
      db,
      id,
      { registry, provider: fakeModel(), capUsd: 1000 },
      noLog,
    );
    setConfigValue(db, 'global_budget_usd', '500');
    let error: unknown;
    try {
      reserveAndCreateChildren(db, id, launch);
    } catch (err) {
      error = err;
    } finally {
      setConfigValue(db, 'global_budget_usd', '10000');
    }
    expect(error).toBeInstanceOf(ServiceError);
    expect((error as ServiceError).code).toBe('budget_exceeded');
    expect(getRunById(db, id)?.status).toBe('pending');
    expect(childCount(id)).toBe(0);
  });

  it('allows only the first validated concurrent launch to reserve a run', async () => {
    const id = pendingRun(2, 1000);
    const options = { registry, provider: fakeModel(), capUsd: 1000 };
    const first = await validateLaunch(db, id, options, noLog);
    const second = await validateLaunch(db, id, options, noLog);

    reserveAndCreateChildren(db, id, first);
    const handle = spawnRun(db, id, first, { registry, maxConcurrency: 1 });
    expect(() => reserveAndCreateChildren(db, id, second)).toThrow(
      new ServiceError('conflict', `Run ${id} is already running`),
    );
    expect(getRunById(db, id)?.status).toBe('running');
    expect(childCount(id)).toBe(2);
    await handle.done;
  });

  it('refuses reservation if the dossier was reopened after launch validation', async () => {
    const id = pendingRun(1, 1000);
    const launch = await validateLaunch(
      db,
      id,
      { registry, provider: fakeModel(), capUsd: 1000 },
      noLog,
    );
    workspace.reopenCaseDossier(db, 'launch-case');
    try {
      expect(() => reserveAndCreateChildren(db, id, launch)).toThrow(
        new ServiceError(
          'precondition',
          'The dossier must be finalized before running a simulation',
        ),
      );
      expect(getRunById(db, id)?.status).toBe('pending');
      expect(childCount(id)).toBe(0);
    } finally {
      workspace.finalizeCaseDossier(db, 'launch-case');
    }
  });

  it('writes one child row per sub-run and marks the run running', async () => {
    const id = pendingRun(2, 1000);
    const launch = await validateLaunch(
      db,
      id,
      { registry, provider: fakeModel(), capUsd: 1000 },
      noLog,
    );
    try {
      reserveAndCreateChildren(db, id, launch);
      expect(getRunById(db, id)?.status).toBe('running');
      expect(childCount(id)).toBe(2);
      expect(getRunById(db, `${id}-2`)?.parent_run_id).toBe(id);
      // The enforced cap is stored, so the next launch's budget check sees it.
      expect(getRunById(db, id)?.cost_cap_usd).toBe(1000);
      expect(getRunById(db, id)?.heartbeat_at).not.toBeNull();
      expect(() => workspace.reopenCaseDossier(db, 'launch-case')).toThrow(
        /A simulation of this case is running/,
      );
    } finally {
      finishRun(db, id, 'stopped', null, []);
    }
  });
});

describe('spawnRun and the registry lifecycle', () => {
  it('registers the launch while it runs and removes it when it settles', async () => {
    const id = pendingRun(1, 1000);
    const launch = await validateLaunch(
      db,
      id,
      { registry, provider: fakeModel(10), capUsd: 1000 },
      noLog,
    );
    reserveAndCreateChildren(db, id, launch);
    const handle = spawnRun(db, id, launch, { registry, maxConcurrency: 1 });
    expect(registry.has(id)).toBe(true);
    const outcome = await handle.done;
    expect(outcome.status).toBe('completed');
    expect(registry.has(id)).toBe(false);
  });

  it('stop-all on the registry that holds the launch stops it, and a new launch can start', async () => {
    const first = pendingRun(1, 1000);
    const launch1 = await validateLaunch(
      db,
      first,
      { registry, provider: fakeModel(50), capUsd: 1000 },
      noLog,
    );
    reserveAndCreateChildren(db, first, launch1);
    const handle1 = spawnRun(db, first, launch1, { registry, maxConcurrency: 1 });
    expect(registry.has(first)).toBe(true);

    await coordinator.stopAllLaunches(registry, 30_000);
    const stopped = await handle1.done;
    expect(stopped.status).toBe('stopped');
    expect(registry.has(first)).toBe(false);
    expect(registry.isClosing).toBe(false);

    const second = pendingRun(1, 1000);
    const handle2 = await startLegacyLaunch(db, second, {
      registry,
      provider: fakeModel(),
      capUsd: 1000,
    });
    expect(registry.has(second)).toBe(true);
    await handle2.done;
    expect(registry.has(second)).toBe(false);
  });
});
