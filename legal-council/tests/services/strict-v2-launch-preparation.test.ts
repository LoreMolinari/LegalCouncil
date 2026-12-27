import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openTestDb, closeDb, getRunById } from '../../src/db/index.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2Initial } from '../../src/engine/strict-v2-initial-validator.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { bootstrapValidatedStrictV2Launch } from '../../src/services/strict-v2-bootstrap.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { createRunRecord } from '../../src/services/run-coordinator.js';
import { validateLaunch } from '../../src/services/run-launch.js';
import { prepareStrictV2MockLaunch } from '../../src/services/strict-v2-launch-preparation.js';
import type { RunModel } from '../../src/services/run-providers.js';
import * as workspace from '../../src/services/workspace.js';

let db: Database.Database;
const registry = new LaunchRegistry();
const provider: RunModel = {
  callAgent: async () => {
    throw new Error('Provider must not be called');
  },
  getName: () => 'fake',
  close: () => {},
};

beforeAll(async () => {
  db = openTestDb();
  workspace.createCaseRecord(db, {
    id: 'strict-preparation-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  workspace.uploadDocument(db, 'strict-preparation-case', {
    filename: 'atto.txt',
    data: Buffer.from('Il convenuto non ha pagato le fatture. Art. 1453 c.c.'),
    side: 'attore',
    classification: 'claim',
  });
  await workspace.draftDossierLocally(db, 'strict-preparation-case');
  workspace.finalizeCaseDossier(db, 'strict-preparation-case');
});

afterAll(() => closeDb());

async function pendingLaunch(nRuns = 2) {
  const run = createRunRecord(db, 'strict-preparation-case', {
    procedureId: 'civil_ordinary',
    nRuns,
    capUsd: 100,
  });
  return validateLaunch(db, run.id, { registry, provider }, () => {});
}

describe('strict v2 initial launch preparation', () => {
  it('derives detached machine checkpoints from actual validated launch inputs without writing', async () => {
    const launch = await pendingLaunch();
    const prepared = prepareStrictV2MockLaunch(db, launch);
    expect(validateStrictV2Initial(prepared.snapshot, prepared.checkpoints)).toBe(true);
    expect(prepared.snapshot.run.root).toMatchObject({
      id: launch.run.id,
      cost_cap_usd: 100,
      n_runs: 2,
    });
    expect(prepared.snapshot.run.provider).toMatchObject({
      provider: 'mock',
      credentialScope: '',
    });
    expect(prepared.snapshot.run.children.map((child) => child.id)).toEqual([
      `${launch.run.id}-1`,
      `${launch.run.id}-2`,
    ]);
    for (const [index, child] of prepared.snapshot.run.children.entries()) {
      const machine = createMachineState(
        prepared.snapshot.run.procedure,
        child.profile,
        child.axes,
      );
      machine.status = 'running';
      expect(prepared.checkpoints[index]).toEqual({
        version: 1,
        childId: child.id,
        revision: 1,
        machine: save(machine, 0),
        openTurn: null,
        terminal: null,
      });
    }
    const savedLabel = prepared.snapshot.run.procedure.label_it;
    launch.procedure.label_it = 'changed';
    launch.profile.length = 'detailed';
    expect(prepared.snapshot.run.procedure.label_it).toBe(savedLabel);
    expect(prepared.snapshot.run.root.profile.length).not.toBe('detailed');
    expect(getRunById(db, launch.run.id)?.status).toBe('pending');
    expect(
      db.prepare('SELECT count(*) FROM runs WHERE parent_run_id = ?').pluck().get(launch.run.id),
    ).toBe(0);
    expect(
      db
        .prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?')
        .pluck()
        .get(launch.run.id),
    ).toBe(0);
  });

  it('refuses incompatible caps, profiles, axes and procedure versions', async () => {
    const launch = await pendingLaunch(1);
    for (const changed of [
      { ...launch, cap: 0 },
      { ...launch, cap: Number.MAX_VALUE },
      { ...launch, profile: { ...launch.profile, length: 'detailed' as const } },
      { ...launch, axes: [] },
      { ...launch, procedure: { ...launch.procedure, version: launch.procedure.version + 1 } },
    ]) {
      expect(() => prepareStrictV2MockLaunch(db, changed)).toThrow(/incompatible/);
    }
    expect(getRunById(db, launch.run.id)?.status).toBe('pending');
  });

  it('atomically reserves an approved cap override and refuses a stale stored cap', async () => {
    const launch = await pendingLaunch(1);
    const prepared = prepareStrictV2MockLaunch(db, { ...launch, cap: 75 });
    const owner = { pid: process.pid, processIdentity: 'diagnostic', handshakeId: 'diagnostic' };
    prepareStrictV2Writer(db);
    db.prepare('UPDATE runs SET cost_cap_usd = ? WHERE id = ?').run(90, launch.run.id);
    expect(() => bootstrapValidatedStrictV2Launch(db, { ...prepared, owner }, () => 1000)).toThrow(
      /setup changed/,
    );
    expect(getRunById(db, launch.run.id)).toMatchObject({ status: 'pending', cost_cap_usd: 90 });
    db.prepare('UPDATE runs SET cost_cap_usd = ? WHERE id = ?').run(100, launch.run.id);
    expect(() => bootstrapValidatedStrictV2Launch(db, { ...prepared, owner }, () => 74)).toThrow(
      /budget exceeded/,
    );
    expect(getRunById(db, launch.run.id)).toMatchObject({ status: 'pending', cost_cap_usd: 100 });
    bootstrapValidatedStrictV2Launch(db, { ...prepared, owner }, () => 1000);
    expect(getRunById(db, launch.run.id)).toMatchObject({ status: 'running', cost_cap_usd: 75 });
    expect(
      db
        .prepare('SELECT full_cap FROM strict_v2_roots WHERE root_id = ?')
        .pluck()
        .get(launch.run.id),
    ).toBe(75);
    expect(
      db
        .prepare('SELECT cost_cap_usd FROM runs WHERE parent_run_id = ?')
        .pluck()
        .get(launch.run.id),
    ).toBe(75);
    db.prepare('UPDATE runs SET status = ? WHERE id = ? OR parent_run_id = ?').run(
      'errored',
      launch.run.id,
      launch.run.id,
    );
  });

  it('refuses a dossier reopened after validation without reserving', async () => {
    const launch = await pendingLaunch(1);
    workspace.reopenCaseDossier(db, 'strict-preparation-case');
    try {
      expect(() => prepareStrictV2MockLaunch(db, launch)).toThrow(/finalized dossier/);
      expect(getRunById(db, launch.run.id)?.status).toBe('pending');
    } finally {
      workspace.finalizeCaseDossier(db, 'strict-preparation-case');
    }
  });

  it('feeds the diagnostic bootstrap and atomically refuses a stale dossier', async () => {
    const launch = await pendingLaunch(1);
    const prepared = prepareStrictV2MockLaunch(db, launch);
    const owner = { pid: process.pid, processIdentity: 'diagnostic', handshakeId: 'diagnostic' };
    prepareStrictV2Writer(db);
    db.prepare('UPDATE dossier SET facts = ? WHERE case_id = ?').run(
      'changed after preparation',
      launch.run.case_id,
    );
    expect(() => bootstrapValidatedStrictV2Launch(db, { ...prepared, owner }, () => 1000)).toThrow(
      /dossier changed/,
    );
    expect(getRunById(db, launch.run.id)?.status).toBe('pending');
    expect(
      db
        .prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?')
        .pluck()
        .get(launch.run.id),
    ).toBe(0);
    expect(() => prepareStrictV2MockLaunch(db, launch)).toThrow(/dossier changed/);
    const refreshedLaunch = await validateLaunch(
      db,
      launch.run.id,
      { registry, provider },
      () => {},
    );
    const refreshed = prepareStrictV2MockLaunch(db, refreshedLaunch);
    bootstrapValidatedStrictV2Launch(db, { ...refreshed, owner }, () => 1000);
    expect(getRunById(db, launch.run.id)?.status).toBe('running');
    expect(
      db
        .prepare('SELECT count(*) FROM strict_v2_checkpoints WHERE root_id = ?')
        .pluck()
        .get(launch.run.id),
    ).toBe(1);
  });
});
