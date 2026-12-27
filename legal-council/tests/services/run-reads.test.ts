/**
 * Interface of run-reads.ts: read-only views of runs. A completed run reads back with the same
 * RunView shape whether it is fetched alone (getRunView) or listed with its case (listCaseRuns).
 * A fake model and a temporary database; no network.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type Database from 'better-sqlite3';
import { openTestDb, closeDb } from '../../src/db/index.js';
import * as workspace from '../../src/services/workspace.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import * as coordinator from '../../src/services/run-coordinator.js';
import * as reads from '../../src/services/run-reads.js';
import { setConfigValue } from '../../src/services/settings.js';
import { startLegacyLaunch } from '../helpers/legacy-launch.js';

const SAMPLE = 'Con contratto del 15/01/2024 il convenuto non ha pagato le fatture. Art. 1453 c.c.';

const RUN_VIEW_KEYS = [
  'active_in_this_process',
  'case_id',
  'completed_at',
  'cost_cap_usd',
  'cost_estimate_usd',
  'created_at',
  'error_message',
  'id',
  'n_runs',
  'procedure_id',
  'seats',
  'spend_usd',
  'started_at',
  'status',
];

let db: Database.Database;

/** The launch registry of this test process: one owner, passed explicitly. */
const registry = new LaunchRegistry();

beforeAll(async () => {
  db = openTestDb();
  setConfigValue(db, 'global_budget_usd', '10000');
  workspace.createCaseRecord(db, {
    id: 'reads-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  workspace.uploadDocument(db, 'reads-case', {
    filename: 'atto.txt',
    data: Buffer.from(SAMPLE),
    side: 'attore',
    classification: 'claim',
  });
  await workspace.draftDossierLocally(db, 'reads-case');
  workspace.finalizeCaseDossier(db, 'reads-case');
});

afterAll(() => {
  closeDb();
});

describe('run-reads interface', () => {
  it('returns the same RunView shape for a completed run from getRunView and listCaseRuns', async () => {
    const run = coordinator.createRunRecord(db, 'reads-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    const outcome = await (
      await startLegacyLaunch(db, run.id, {
        registry,
        provider: {
          async callAgent() {
            return { content: 'Atto simulato.', isAiGenerated: true, costUsd: 0.5 };
          },
          getName: () => 'priced-model',
          close: () => {},
        },
        capUsd: 1000,
        maxConcurrency: 1,
      })
    ).done;
    expect(outcome.status).toBe('completed');

    const view = reads.getRunView(db, run.id, registry);
    expect(Object.keys(view).sort()).toEqual(RUN_VIEW_KEYS);
    expect(view.status).toBe('completed');
    expect(view.active_in_this_process).toBe(false);
    expect(view.spend_usd).toBeGreaterThan(0);

    const listed = reads.listCaseRuns(db, 'reads-case', registry).find((r) => r.id === run.id);
    expect(listed).toEqual(view);
  });

  it('reads an unknown run as not_found rather than an empty view', () => {
    expect(() => reads.getRunView(db, 'run-unknown', registry)).toThrow(
      /Run not found: run-unknown/,
    );
  });

  it('run spend agrees between getRunView and getRunResults', async () => {
    const run = coordinator.createRunRecord(db, 'reads-case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1000,
    });
    const outcome = await (
      await startLegacyLaunch(db, run.id, {
        registry,
        provider: {
          async callAgent() {
            return { content: 'Agreement test.', isAiGenerated: true, costUsd: 1.23 };
          },
          getName: () => 'priced-model',
          close: () => {},
        },
        capUsd: 1000,
        maxConcurrency: 1,
      })
    ).done;
    expect(outcome.status).toBe('completed');

    const view = reads.getRunView(db, run.id, registry);
    const results = reads.getRunResults(db, run.id, registry);
    expect(results.run.spend_usd).toBe(view.spend_usd);
    expect(results.total_spend_usd).toBe(view.spend_usd);

    const all = reads.listCaseRuns(db, 'reads-case', registry);
    expect(all.length).toBeGreaterThanOrEqual(2);
    for (const listed of all) {
      expect(listed.spend_usd).toBe(reads.getRunView(db, listed.id, registry).spend_usd);
    }
  });
});
