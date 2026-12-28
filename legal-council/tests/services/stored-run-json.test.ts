import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { closeDb, getRunById, openTestDb } from '../../src/db/index.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { estimatePendingRun } from '../../src/services/run-estimate.js';
import { parseProfile } from '../../src/services/run-setup.js';
import { validateLaunch } from '../../src/services/run-launch.js';
import type { RunModel } from '../../src/services/run-providers.js';
import { getRunResults } from '../../src/services/run-reads.js';
import * as workspace from '../../src/services/workspace.js';
import * as coordinator from '../../src/services/run-coordinator.js';
import { seedRun } from '../core/insights/fixtures.js';

const CASE = 'stored-json-case';
const registry = new LaunchRegistry();
const model = { provider: 'mock', model: 'mock' } as unknown as RunModel;
let db: Database.Database;

beforeAll(async () => {
  db = openTestDb();
  workspace.createCaseRecord(db, {
    id: CASE,
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  await workspace.uploadDocumentWithText(db, CASE, {
    filename: 'atto.txt',
    data: Buffer.from('Il convenuto non ha pagato le fatture. Art. 1453 c.c.'),
    side: 'attore',
    classification: 'claim',
  });
  await workspace.draftDossierLocally(db, CASE);
  workspace.finalizeCaseDossier(db, CASE);
});

afterAll(() => closeDb());

function pendingRun(): string {
  return coordinator.createRunRecord(db, CASE, { procedureId: 'civil_ordinary', nRuns: 1 }).id;
}

const corrupt = (runId: string) => ({
  code: 'precondition',
  message: expect.stringMatching(new RegExp(`of run ${runId} is not (valid JSON|a JSON object)`)),
});

describe('a corrupt stored JSON column', () => {
  it('refuses the results of a run instead of hiding its penal outcome', () => {
    seedRun(db, CASE, {
      id: 'stored-json-run',
      subRuns: [{ id: 'stored-json-run-1', normalized: 'favourable', ruling: 'DISPOSITIVO: A.' }],
    });
    db.prepare("UPDATE run_outcomes SET penal_outcome_json = '{broken' WHERE run_id = ?").run(
      'stored-json-run',
    );
    expect(() => getRunResults(db, 'stored-json-run', registry)).toThrow(
      expect.objectContaining(corrupt('stored-json-run')),
    );
  });

  it.each(['profile_json', 'axes_json'])(
    'refuses to estimate or launch a pending run with a corrupt %s',
    async (column) => {
      const runId = pendingRun();
      db.prepare(`UPDATE runs SET ${column} = '{broken' WHERE id = ?`).run(runId);
      expect(() => estimatePendingRun(db, runId)).toThrow(expect.objectContaining(corrupt(runId)));
      await expect(
        validateLaunch(db, runId, { registry, provider: model }, () => {}),
      ).rejects.toMatchObject(corrupt(runId));
      expect(getRunById(db, runId)?.status).toBe('pending');
    },
  );

  it.each([
    ['null', 'precondition'],
    ['[]', 'precondition'],
    ['', 'precondition'],
    ['{"fidelity":"invalid"}', 'validation'],
  ])('refuses to estimate or launch a pending run whose profile is "%s"', async (profile, code) => {
    const runId = pendingRun();
    db.prepare('UPDATE runs SET profile_json = ? WHERE id = ?').run(profile, runId);
    const refusal = expect.objectContaining(code === 'precondition' ? corrupt(runId) : { code });
    expect(() => estimatePendingRun(db, runId)).toThrow(refusal);
    await expect(
      validateLaunch(db, runId, { registry, provider: model }, () => {}),
    ).rejects.toEqual(refusal);
    expect(getRunById(db, runId)?.status).toBe('pending');
  });
});

it.each([null, [], 42, 'full'])('refuses the profile %j of a caller', (profile) => {
  expect(() => parseProfile(profile as never)).toThrow('profile must be an object');
});
