import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { closeDb, getRunById, openTestDb } from '../../src/db/index.js';
import { createRunRecord } from '../../src/services/run-estimate.js';
import { validateLaunch } from '../../src/services/run-launch.js';
import { reserveAndCreateChildren } from '../../src/services/legacy-run-launch.js';
import { spawnRun } from '../../src/services/legacy-run-spawn.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { setConfigValue } from '../../src/services/settings.js';
import * as workspace from '../../src/services/workspace.js';

let db: Database.Database;
const provider = {
  callAgent: vi.fn(async () => ({ content: 'Atto simulato.', isAiGenerated: true })),
  getName: () => 'fake',
  close: vi.fn(),
};

beforeAll(async () => {
  db = openTestDb();
  setConfigValue(db, 'global_budget_usd', '10000');
  workspace.createCaseRecord(db, {
    id: 'launch-seam-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  workspace.uploadDocument(db, 'launch-seam-case', {
    filename: 'atto.txt',
    data: Buffer.from('Il convenuto non ha pagato le fatture.'),
    side: 'attore',
    classification: 'claim',
  });
  await workspace.draftDossierLocally(db, 'launch-seam-case');
  workspace.finalizeCaseDossier(db, 'launch-seam-case');
});

afterAll(() => closeDb());

async function pending(registry: LaunchRegistry) {
  const run = createRunRecord(db, 'launch-seam-case', {
    procedureId: 'civil_ordinary',
    nRuns: 1,
    capUsd: 100,
  });
  const launch = await validateLaunch(db, run.id, { registry, provider }, () => {});
  return { run, launch };
}

describe('production launch seam', () => {
  it('refuses a different root before recovery, reservation, or spawn', async () => {
    const registry = new LaunchRegistry();
    const first = await pending(registry);
    const second = await pending(registry);
    expect(() => reserveAndCreateChildren(db, second.run.id, first.launch)).toThrow(
      /does not match/,
    );
    expect(() => spawnRun(db, second.run.id, first.launch, { registry })).toThrow(/does not match/);
    expect(getRunById(db, first.run.id)?.status).toBe('pending');
    expect(getRunById(db, second.run.id)?.status).toBe('pending');
    expect(registry.has(second.run.id)).toBe(false);
  });

  it.each([
    ['case_id', 'other-case'],
    ['procedure_id', 'other-procedure'],
    ['procedure_version', '99'],
    ['n_runs', 2],
    ['axes_json', '[]'],
    ['profile_json', '{}'],
    ['cost_estimate_usd', 999],
    ['cost_cap_usd', 101],
  ])('refuses a changed %s under the reservation lock', async (column, value) => {
    const registry = new LaunchRegistry();
    const { run, launch } = await pending(registry);
    if (column === 'case_id') {
      workspace.createCaseRecord(db, {
        id: `other-${run.id}`,
        procedure_type: 'civil',
        role: 'attore',
        proceeding_start_date: '2024-01-15',
      });
      value = `other-${run.id}`;
    }
    db.prepare(`UPDATE runs SET ${column} = ? WHERE id = ?`).run(value, run.id);
    const changed = getRunById(db, run.id);
    expect(() => reserveAndCreateChildren(db, run.id, launch)).toThrow(/setup changed/);
    expect(getRunById(db, run.id)).toEqual(changed);
    expect(
      db.prepare('SELECT count(*) FROM runs WHERE parent_run_id = ?').pluck().get(run.id),
    ).toBe(0);
  });

  it('does not start a worker if registry registration fails', async () => {
    const registry = new LaunchRegistry();
    const { run, launch } = await pending(registry);
    reserveAndCreateChildren(db, run.id, launch);
    const beforeCalls = provider.callAgent.mock.calls.length;
    vi.spyOn(registry, 'register').mockReturnValue(false);
    expect(() => spawnRun(db, run.id, launch, { registry })).toThrow(/already active/);
    await Promise.resolve();
    await Promise.resolve();
    expect(provider.callAgent).toHaveBeenCalledTimes(beforeCalls);
    expect(getRunById(db, run.id)?.status).toBe('running');
    expect(registry.has(run.id)).toBe(false);
  });

  it('honors a stop requested immediately after registration', async () => {
    const registry = new LaunchRegistry();
    const { run, launch } = await pending(registry);
    reserveAndCreateChildren(db, run.id, launch);
    const handle = spawnRun(db, run.id, launch, { registry });
    handle.stop();
    expect((await handle.done).status).toBe('stopped');
    expect(registry.has(run.id)).toBe(false);
  });
});
