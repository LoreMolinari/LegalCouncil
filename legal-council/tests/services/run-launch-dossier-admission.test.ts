import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { closeDb, getRunById, openTestDb } from '../../src/db/index.js';
import { getDossierByCaseId, updateDossier } from '../../src/db/dossier.js';
import { createRunRecord } from '../../src/services/run-estimate.js';
import { validateLaunch } from '../../src/services/run-launch.js';
import { reserveAndCreateChildren } from '../../src/services/legacy-run-launch.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { setConfigValue } from '../../src/services/settings.js';
import * as workspace from '../../src/services/workspace.js';

let db: Database.Database;

const provider = {
  callAgent: async () => ({ content: 'Atto simulato.', isAiGenerated: true }),
  getName: () => 'fake',
  close: () => {},
};

beforeEach(async () => {
  db = openTestDb();
  setConfigValue(db, 'global_budget_usd', '1000');
  workspace.createCaseRecord(db, {
    id: 'dossier-admission-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  workspace.uploadDocument(db, 'dossier-admission-case', {
    filename: 'atto.txt',
    data: Buffer.from('Il convenuto non ha pagato le fatture.'),
    side: 'attore',
    classification: 'claim',
  });
  await workspace.draftDossierLocally(db, 'dossier-admission-case');
  workspace.finalizeCaseDossier(db, 'dossier-admission-case');
});

afterEach(() => closeDb());

async function preparedLaunch() {
  const run = createRunRecord(db, 'dossier-admission-case', {
    procedureId: 'civil_ordinary',
    nRuns: 1,
    capUsd: 10,
  });
  const registry = new LaunchRegistry();
  const launch = await validateLaunch(db, run.id, { registry, provider }, () => {});
  return { run, launch };
}

describe('launch dossier admission', () => {
  it.each(['facts', 'issues', 'timeline'] as const)(
    'refuses changed finalized %s before creating children or reserving',
    async (field) => {
      const { run, launch } = await preparedLaunch();
      updateDossier(db, run.case_id, { [field]: 'changed' });

      expect(() => reserveAndCreateChildren(db, run.id, launch)).toThrow(/dossier changed/);
      expect(getRunById(db, run.id)?.status).toBe('pending');
      expect(
        db.prepare('SELECT count(*) FROM runs WHERE parent_run_id = ?').pluck().get(run.id),
      ).toBe(0);
    },
  );

  it('refuses a different dossier identity even when its content is unchanged', async () => {
    const { run, launch } = await preparedLaunch();
    db.prepare('UPDATE dossier SET id = ? WHERE case_id = ?').run('replacement', run.case_id);

    expect(() => reserveAndCreateChildren(db, run.id, launch)).toThrow(/dossier changed/);
    expect(getRunById(db, run.id)?.status).toBe('pending');
  });

  it('accepts unchanged content even when a timestamp changes', async () => {
    const { run, launch } = await preparedLaunch();
    const dossier = getDossierByCaseId(db, run.case_id)!;
    db.prepare('UPDATE dossier SET updated_at = ? WHERE case_id = ?').run(
      '2020-01-01T00:00:00.000Z',
      run.case_id,
    );

    expect(getDossierByCaseId(db, run.case_id)?.facts).toBe(dossier.facts);
    reserveAndCreateChildren(db, run.id, launch);
    expect(getRunById(db, run.id)?.status).toBe('running');
  });
});
