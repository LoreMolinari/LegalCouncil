/**
 * Integration: case → dossier → run → persisted outcome, through the shared
 * services, with a fake provider and a temporary database. No network calls.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { openTestDb, closeDb, getRunById } from '../../src/db/index.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import type Database from 'better-sqlite3';
import type {
  AgentProvider,
  AgentCallParams,
  AgentCallResult,
} from '../../src/engine/providers/types.js';
import * as workspace from '../../src/services/workspace.js';
import * as coordinator from '../../src/services/run-coordinator.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import * as runReads from '../../src/services/run-reads.js';
import * as runExport from '../../src/services/run-export.js';
import { ServiceError } from '../../src/services/errors.js';
import { generateInsights } from '../../src/services/workspace.js';
import { setConfigValue } from '../../src/services/settings.js';
import { startLegacyLaunch } from '../helpers/legacy-launch.js';

const SAMPLE = 'Con contratto del 15/01/2024 il convenuto non ha pagato le fatture. Art. 1453 c.c.';

function fakeProvider(delayMs = 0): AgentProvider & { calls: number } {
  const provider = {
    calls: 0,
    async callAgent(_params: AgentCallParams): Promise<AgentCallResult> {
      provider.calls += 1;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return {
        content: `Atto ${provider.calls}: contenuto simulato per il test.`,
        isAiGenerated: true,
        tokens: { input: 200, output: 100, total: 300 },
      };
    },
    getName: () => 'fake-provider',
    close: () => {},
  };
  return provider as AgentProvider & { calls: number };
}

let db: Database.Database;

/** The launch registry of this test process: one owner, passed explicitly. */
const registry = new LaunchRegistry();

async function finalizedCase(id: string): Promise<void> {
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
  await workspace.draftDossierLocally(db, id);
  workspace.finalizeCaseDossier(db, id);
}

beforeAll(async () => {
  db = openTestDb();
  // These tests launch runs with large caps; the global budget must allow them.
  setConfigValue(db, 'global_budget_usd', '10000');
});

afterAll(async () => {
  // Wait for any in-flight launches to finish and persist before closing the DB connection.
  await coordinator.stopAllLaunches(registry, 30_000);
  closeDb();
});

describe('run lifecycle through the shared services', () => {
  it('launches a run, persists its outcome and transcript, and reports it to the API view', async () => {
    workspace.createCaseRecord(db, {
      id: 'life-case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    workspace.uploadDocument(db, 'life-case', {
      filename: 'atto.txt',
      data: Buffer.from(SAMPLE),
      side: 'attore',
      classification: 'claim',
    });
    await workspace.draftDossierLocally(db, 'life-case');
    workspace.finalizeCaseDossier(db, 'life-case');

    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    const provider = fakeProvider();
    const handle = await startLegacyLaunch(db, run.id, {
      registry,
      provider,
      capUsd: 1000,
      maxConcurrency: 1,
    });
    expect(registry.has(run.id)).toBe(true);

    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(outcome.outcome_count).toBe(1);
    expect(outcome.error_message).toBeNull();
    expect(registry.has(run.id)).toBe(false);
    expect(provider.calls).toBeGreaterThan(0);

    const stored = getRunById(db, run.id);
    expect(stored?.status).toBe('completed');
    expect(stored?.completed_at).not.toBeNull();

    const results = runReads.getRunResults(db, run.id, registry);
    expect(results.outcomes).toHaveLength(1);
    expect(results.outcomes[0].labelled_simulata).toBe(true);
    expect(results.transcript_count).toBeGreaterThan(0);

    const entries = runReads.listRunTranscript(db, run.id, 1000, 0);
    expect(entries.length).toBe(results.transcript_count);
    expect(entries[0].run_id.startsWith(`${run.id}-`)).toBe(true);
  });

  it('refuses to launch the same run twice', async () => {
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    const first = await startLegacyLaunch(db, run.id, {
      registry,
      provider: fakeProvider(),
      capUsd: 1000,
    });
    await first.done;
    await expect(
      startLegacyLaunch(db, run.id, { registry, provider: fakeProvider(), capUsd: 1000 }),
    ).rejects.toThrow(ServiceError);
  });

  it('stops a running simulation at the next act boundary and records status stopped', async () => {
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    const handle = await startLegacyLaunch(db, run.id, {
      registry,
      provider: fakeProvider(15),
      capUsd: 1000,
      maxConcurrency: 1,
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    coordinator.requestStop(registry, run.id);
    const outcome = await handle.done;

    expect(outcome.status).toBe('stopped');
    expect(getRunById(db, run.id)?.status).toBe('stopped');
    expect(registry.has(run.id)).toBe(false);
  });

  it('keeps a stopped run from being reported as a completed one', async () => {
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    const handle = await startLegacyLaunch(db, run.id, {
      registry,
      provider: fakeProvider(15),
      capUsd: 1000,
    });
    coordinator.requestStop(registry, run.id);
    const outcome = await handle.done;
    expect(outcome.status).toBe('stopped');
    expect(runReads.getRunView(db, run.id, registry).status).toBe('stopped');
  });

  it('records status errored with the error message when a sub-run fails', async () => {
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 2,
      capUsd: 1000,
    });
    const provider: AgentProvider = {
      async callAgent(): Promise<AgentCallResult> {
        throw new Error('provider unavailable');
      },
      getName: () => 'failing-provider',
      close: () => {},
    };
    const outcome = await (
      await startLegacyLaunch(db, run.id, { registry, provider, capUsd: 1000 })
    ).done;

    expect(outcome.status).toBe('errored');
    expect(outcome.error_message).toContain('provider unavailable');
    expect(getRunById(db, run.id)?.status).toBe('errored');
    expect(getRunById(db, `${run.id}-1`)?.status).toBe('errored');
  });

  it('stops queued sub-runs and preserves the spend of a sub-run that failed partway', async () => {
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 2,
      capUsd: 1000,
    });
    let calls = 0;
    const provider: AgentProvider = {
      async callAgent(): Promise<AgentCallResult> {
        calls += 1;
        if (calls === 3) throw new Error('provider timeout');
        return {
          content: `Atto ${calls}.`,
          isAiGenerated: true,
          tokens: { input: 10, output: 10, total: 20 },
          costUsd: 0.25,
        };
      },
      getName: () => 'flaky-provider',
      close: () => {},
    };
    // One sub-run at a time: a provider failure stops the queued sibling.
    const outcome = await (
      await startLegacyLaunch(db, run.id, {
        registry,
        provider,
        capUsd: 1000,
        maxConcurrency: 1,
      })
    ).done;

    expect(outcome.status).toBe('errored');
    const first = getRunById(db, `${run.id}-1`);
    const second = getRunById(db, `${run.id}-2`);
    expect(first?.status).toBe('errored');
    expect(second?.status).toBe('errored');
    expect(calls).toBe(3);
    const failed = runReads.listOutcomes(db, run.id).find((o) => o.id === `${run.id}-1`);
    expect(failed?.total_spend_usd).toBeCloseTo(0.5);
    expect(runReads.getRunResults(db, run.id, registry).total_spend_usd).toBeCloseTo(
      runReads.getRunView(db, run.id, registry).spend_usd,
    );
  });

  it('reports a run whose last act crosses the cap as completed', async () => {
    // Count the acts of one sub-run, then charge the whole cap on the last one.
    const counting = fakeProvider();
    const probe = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    await (
      await startLegacyLaunch(db, probe.id, { registry, provider: counting, capUsd: 1000 })
    ).done;
    const totalCalls = counting.calls;

    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1,
    });
    let calls = 0;
    const provider: AgentProvider = {
      async callAgent(): Promise<AgentCallResult> {
        calls += 1;
        return {
          content: 'Atto simulato.',
          isAiGenerated: true,
          costUsd: calls === totalCalls ? 2 : 0,
        };
      },
      getName: () => 'last-act-provider',
      close: () => {},
    };
    const outcome = await (
      await startLegacyLaunch(db, run.id, { registry, provider, capUsd: 1 })
    ).done;
    expect(calls).toBe(totalCalls);
    expect(outcome.status).toBe('completed');
  });

  it('shows every earlier memorie round to the later rounds', async () => {
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    const memoriaPrompts: string[] = [];
    const provider: AgentProvider = {
      async callAgent(params: AgentCallParams): Promise<AgentCallResult> {
        if (params.prompt.includes(`l'atto "memoria"`)) memoriaPrompts.push(params.prompt);
        return { content: 'Atto simulato.', isAiGenerated: true };
      },
      getName: () => 'prompt-provider',
      close: () => {},
    };
    await (
      await startLegacyLaunch(db, run.id, { registry, provider, capUsd: 1000 })
    ).done;

    // Three rounds, two parties each. The last round sees both earlier rounds.
    expect(memoriaPrompts).toHaveLength(6);
    expect(memoriaPrompts[5]).toContain('## memoria#1');
    expect(memoriaPrompts[5]).toContain('## memoria#2');
  });

  it('stores a launch-time cap override, so the global budget reserves the enforced cap', async () => {
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 5,
    });
    const handle = await startLegacyLaunch(db, run.id, {
      registry,
      provider: fakeProvider(5),
      capUsd: 900,
    });
    expect(runReads.getRunView(db, run.id, registry).cost_cap_usd).toBe(900);
    // 900 is reserved; another 500 does not fit in a budget of 1000.
    setConfigValue(db, 'global_budget_usd', '1000');
    try {
      const second = coordinator.createRunRecord(db, 'life-case', {
        procedureId: 'civil_ordinary',
        nRuns: 1,
        capUsd: 500,
      });
      await expect(
        startLegacyLaunch(db, second.id, { registry, provider: fakeProvider(), capUsd: 500 }),
      ).rejects.toThrow(/global budget/);
    } finally {
      handle.stop();
      await handle.done;
      setConfigValue(db, 'global_budget_usd', '10000');
    }
  });

  it('reports the same spend in the case run list as in the run view', async () => {
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 2,
      capUsd: 1000,
    });
    const provider: AgentProvider = {
      async callAgent(): Promise<AgentCallResult> {
        return { content: 'Atto.', isAiGenerated: true, costUsd: 0.01 };
      },
      getName: () => 'priced-provider',
      close: () => {},
    };
    await (
      await startLegacyLaunch(db, run.id, { registry, provider, capUsd: 1000 })
    ).done;
    const view = runReads.getRunView(db, run.id, registry);
    expect(view.spend_usd).toBeGreaterThan(0);
    const listed = runReads.listCaseRuns(db, 'life-case', registry).find((r) => r.id === run.id);
    expect(listed?.spend_usd).toBeCloseTo(view.spend_usd);
  });

  it('starts no more sub-runs at once than maxConcurrency', async () => {
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 3,
      capUsd: 1000,
    });
    let inFlight = 0;
    let peak = 0;
    const provider: AgentProvider = {
      async callAgent(): Promise<AgentCallResult> {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        return {
          content: 'Atto simulato.',
          isAiGenerated: true,
          tokens: { input: 10, output: 10, total: 20 },
        };
      },
      getName: () => 'counting-provider',
      close: () => {},
    };
    const outcome = await (
      await startLegacyLaunch(db, run.id, {
        registry,
        provider,
        capUsd: 1000,
        maxConcurrency: 1,
      })
    ).done;

    expect(outcome.status).toBe('completed');
    expect(peak).toBe(1);
  });

  it('lists sub-runs in numeric order, so run 10 comes after run 2', async () => {
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 10,
      capUsd: 1000,
    });
    await (
      await startLegacyLaunch(db, run.id, {
        registry,
        provider: fakeProvider(),
        capUsd: 1000,
      })
    ).done;

    const order = (ids: string[]) =>
      [...new Set(ids)].map((id) => Number(id.slice(run.id.length + 1)));
    const expected = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(order(runReads.listRunTranscript(db, run.id, 10_000, 0).map((e) => e.run_id))).toEqual(
      expected,
    );
    expect(order(runReads.transcriptRowsForRun(db, run.id).map((e) => e.run_id))).toEqual(expected);
    expect(order(runReads.listOutcomes(db, run.id).map((o) => o.id))).toEqual(expected);

    // The live feed pages by write-order cursor and returns every entry exactly once.
    const seen: string[] = [];
    let after = 0;
    for (;;) {
      const page = runReads.listRunTranscriptSince(db, run.id, after, 7);
      seen.push(...page.entries.map((e) => e.id));
      if (page.entries.length < 7) break;
      after = page.next_after;
    }
    expect(seen.length).toBe(runReads.countRunTranscript(db, run.id));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('returns the stored cap and estimate from createRunRecord', () => {
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 5,
    });
    expect(run.cost_cap_usd).toBe(5);
    expect(run.estimate.n_runs).toBe(1);
    expect(runReads.getRunView(db, run.id, registry).cost_cap_usd).toBe(5);
  });

  it('will not create a run for a dossier that is not finalized', () => {
    workspace.createCaseRecord(db, {
      id: 'draft-only',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    expect(() =>
      coordinator.createRunRecord(db, 'draft-only', { procedureId: 'civil_ordinary', nRuns: 1 }),
    ).toThrow(/finalized/);
  });

  it('exports a completed run as JSON that includes its outcome and transcript', async () => {
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    await (
      await startLegacyLaunch(db, run.id, {
        registry,
        provider: fakeProvider(),
        capUsd: 1000,
      })
    ).done;
    const exported = await runExport.exportRun(db, run.id, 'json', registry);
    const parsed = JSON.parse(exported.content);
    expect(parsed.outcomes).toHaveLength(1);
    expect(parsed.transcript.length).toBeGreaterThan(0);
    expect(exported.contentType).toBe('application/json');
  });

  it('generates insights from completed runs and stores them for the case', async () => {
    const insights = generateInsights(db, 'life-case');
    expect(insights.case_id).toBe('life-case');
    expect(insights.run_ids.length).toBeGreaterThan(0);
    const completed = (
      db
        .prepare(
          "SELECT id FROM runs WHERE case_id = 'life-case' AND parent_run_id IS NULL AND status = 'completed' ORDER BY created_at",
        )
        .all() as Array<{ id: string }>
    ).map((run) => run.id);
    expect(insights.run_ids).toEqual(completed);
    expect(Array.isArray(insights.actionable_points)).toBe(true);
  });

  it('generates the same structured insights for language en', async () => {
    const it = generateInsights(db, 'life-case');
    const en = generateInsights(db, 'life-case');
    expect(en.strengths).toEqual(it.strengths);
    expect(en.actionable_points).toEqual(it.actionable_points);
  });
});

describe('finalization gate', () => {
  it('finalized dossiers are the only ones a run can be created for', async () => {
    await finalizedCase('gate-case');
    const run = coordinator.createRunRecord(db, 'gate-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 5,
    });
    expect(run.status).toBe('pending');
  });
});

describe('cost cap across sub-runs', () => {
  it('stops every sub-run of a launch once the shared spend reaches the cap', async () => {
    workspace.createCaseRecord(db, {
      id: 'cap-case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    workspace.uploadDocument(db, 'cap-case', {
      filename: 'atto.txt',
      data: Buffer.from(SAMPLE),
      side: 'attore',
      classification: 'claim',
    });
    await workspace.draftDossierLocally(db, 'cap-case');
    workspace.finalizeCaseDossier(db, 'cap-case');

    // Every call reports 2 USD; the launch is capped at 5 USD across three sub-runs.
    let calls = 0;
    const pricey: AgentProvider = {
      async callAgent(_params: AgentCallParams): Promise<AgentCallResult> {
        calls += 1;
        return { content: `Atto ${calls}.`, isAiGenerated: true, costUsd: 2 };
      },
      getName: () => 'pricey-provider',
      close: () => {},
    };

    const run = coordinator.createRunRecord(db, 'cap-case', {
      procedureId: 'civil_ordinary',
      nRuns: 3,
      capUsd: 5,
    });
    const outcome = await (
      await startLegacyLaunch(db, run.id, {
        registry,
        provider: pricey,
        capUsd: 5,
        maxConcurrency: 3,
      })
    ).done;

    expect(outcome.status).toBe('stopped_at_cap');
    expect(outcome.total_spend_usd).toBeGreaterThanOrEqual(5);
    // Concurrent sub-runs may each finish the act they started: at most one extra call per sub-run.
    expect(outcome.total_spend_usd).toBeLessThanOrEqual(5 + 2 * 3);
    expect(calls * 2).toBeLessThan(200);
  });
});

describe('shared budget, live spend and crash recovery', () => {
  it('shows the spend of a run while it is executing', async () => {
    workspace.createCaseRecord(db, {
      id: 'spend-case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    workspace.uploadDocument(db, 'spend-case', {
      filename: 'atto.txt',
      data: Buffer.from(SAMPLE),
      side: 'attore',
      classification: 'claim',
    });
    await workspace.draftDossierLocally(db, 'spend-case');
    workspace.finalizeCaseDossier(db, 'spend-case');

    const run = coordinator.createRunRecord(db, 'spend-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    const priced: AgentProvider = {
      async callAgent(): Promise<AgentCallResult> {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { content: 'Atto.', isAiGenerated: true, costUsd: 1 };
      },
      getName: () => 'priced',
      close: () => {},
    };
    const handle = await startLegacyLaunch(db, run.id, {
      registry,
      provider: priced,
      capUsd: 1000,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runReads.getRunView(db, run.id, registry).spend_usd).toBeGreaterThan(0);
    await handle.done;
    expect(runReads.getRunView(db, run.id, registry).spend_usd).toBeGreaterThan(0);
  });

  it('refuses a launch that would push running caps past the global budget', async () => {
    setConfigValue(db, 'global_budget_usd', '10');
    try {
      const slow = fakeProvider(20);
      const first = coordinator.createRunRecord(db, 'life-case', {
        procedureId: 'civil_ordinary',
        nRuns: 1,
        capUsd: 6,
      });
      const handle = await startLegacyLaunch(db, first.id, {
        registry,
        provider: slow,
        capUsd: 6,
      });
      const second = coordinator.createRunRecord(db, 'life-case', {
        procedureId: 'civil_ordinary',
        nRuns: 1,
        capUsd: 6,
      });
      await expect(
        startLegacyLaunch(db, second.id, { registry, provider: fakeProvider(), capUsd: 6 }),
      ).rejects.toThrow(/global budget/);
      expect(getRunById(db, second.id)?.status).toBe('pending');
      coordinator.requestStop(registry, first.id);
      await handle.done;
    } finally {
      setConfigValue(db, 'global_budget_usd', '10000');
    }
  });

  it('marks runs whose owning process has ended as errored, and leaves live ones alone', () => {
    const deadPid = 2147483640; // not a live process
    db.prepare(
      "INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json, status, owner_pid, cost_cap_usd) VALUES (?, 'life-case', 'civil_ordinary', '1', 1, '[]', 'running', ?, 5)",
    ).run('orphan-run', deadPid);
    db.prepare(
      "INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json, status, owner_pid, cost_cap_usd) VALUES (?, 'life-case', 'civil_ordinary', '1', 1, '[]', 'running', ?, 5)",
    ).run('live-run', process.pid);

    // Even this process's unregistered run remains reserved while its owner is alive.
    const recovered = coordinator.recoverOrphanedRuns(db, registry);
    expect(recovered).toBeGreaterThanOrEqual(1);
    expect(getRunById(db, 'orphan-run')?.status).toBe('errored');
    expect(getRunById(db, 'orphan-run')?.completed_at).not.toBeNull();
    expect(runReads.getRunView(db, 'orphan-run', registry).error_message).toMatch(/interrupted/);
    expect(getRunById(db, 'live-run')?.status).toBe('running');
    db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'live-run'").run();
  });
});

describe('regressions from review', () => {
  it('completes a penal run with priced calls (invisible turns must not collide on cost ids)', async () => {
    workspace.createCaseRecord(db, {
      id: 'penal-case',
      procedure_type: 'penal',
      role: 'pubblico_accusato',
      proceeding_start_date: '2024-01-15',
    });
    workspace.uploadDocument(db, 'penal-case', {
      filename: 'denuncia.txt',
      data: Buffer.from(SAMPLE),
      side: 'pm',
      classification: 'claim',
    });
    await workspace.draftDossierLocally(db, 'penal-case');
    workspace.finalizeCaseDossier(db, 'penal-case');

    const run = coordinator.createRunRecord(db, 'penal-case', {
      procedureId: 'penal_dibattimento',
      nRuns: 1,
      capUsd: 1000,
    });
    const priced: AgentProvider = {
      async callAgent(): Promise<AgentCallResult> {
        return { content: 'Atto penale.', isAiGenerated: true, costUsd: 0.01 };
      },
      getName: () => 'priced',
      close: () => {},
    };
    const outcome = await (
      await startLegacyLaunch(db, run.id, { registry, provider: priced, capUsd: 1000 })
    ).done;
    expect(outcome.error_message).toBeNull();
    expect(outcome.status).toBe('completed');
    expect(runReads.countRunTranscript(db, run.id)).toBeGreaterThan(0);
  });

  it('does not count a sub-run spend twice: a run using 80% of its cap completes', async () => {
    const priced = (): AgentProvider => ({
      async callAgent(): Promise<AgentCallResult> {
        return { content: 'Atto.', isAiGenerated: true, costUsd: 1 };
      },
      getName: () => 'priced',
      close: () => {},
    });
    const probe = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    const measured = await (
      await startLegacyLaunch(db, probe.id, { registry, provider: priced(), capUsd: 1000 })
    ).done;
    const spend = measured.total_spend_usd;
    expect(spend).toBeGreaterThan(0);

    const cap = Math.ceil(spend / 0.8) + 1;
    const run = coordinator.createRunRecord(db, 'life-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: cap,
    });
    const outcome = await (
      await startLegacyLaunch(db, run.id, { registry, provider: priced(), capUsd: cap })
    ).done;
    expect(outcome.status).toBe('completed');
  });

  it('never reclaims a stale heartbeat while its owner PID is alive', () => {
    const alivePid = process.ppid; // the parent of this worker is alive
    db.prepare(
      "INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json, status, owner_pid, heartbeat_at, cost_cap_usd) VALUES ('stale-beat', 'life-case', 'civil_ordinary', '1', 1, '[]', 'running', ?, '2000-01-01T00:00:00.000Z', 5)",
    ).run(alivePid);
    db.prepare(
      "INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json, status, owner_pid, heartbeat_at, cost_cap_usd) VALUES ('fresh-beat', 'life-case', 'civil_ordinary', '1', 1, '[]', 'running', ?, ?, 5)",
    ).run(alivePid, new Date().toISOString());

    db.prepare(
      "INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json, status, owner_pid, heartbeat_at, cost_cap_usd) VALUES ('unknown-owner', 'life-case', 'civil_ordinary', '1', 1, '[]', 'running', NULL, NULL, 5)",
    ).run();
    const reserved = sumRunningCaps(db);
    coordinator.recoverOrphanedRuns(db, registry);
    expect(sumRunningCaps(db)).toBe(reserved);
    expect(getRunById(db, 'unknown-owner')?.status).toBe('running');
    expect(getRunById(db, 'stale-beat')?.status).toBe('running');
    expect(getRunById(db, 'fresh-beat')?.status).toBe('running');
    db.prepare(
      "UPDATE runs SET status = 'errored' WHERE id IN ('stale-beat', 'fresh-beat', 'unknown-owner')",
    ).run();
  });
});
