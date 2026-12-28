import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { closeDb, openDb } from '../../src/db/connection.js';
import { getCaseById, listCases } from '../../src/db/cases.js';
import { listDocuments } from '../../src/db/documents.js';
import { getDossierByCaseId } from '../../src/db/dossier.js';
import { totalArticleCount } from '../../src/db/law_articles.js';
import { listRuns, updateRun } from '../../src/db/runs.js';
import { loadDemoCorpus } from '../../src/services/corpus.js';
import { seedDemo } from '../../src/services/demo.js';
import { draftDossierWithAi, reopenCaseDossier } from '../../src/services/dossier.js';
import { setConfigValue } from '../../src/services/settings.js';
import { startLaunch } from '../../src/services/run-launch.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { MockExtractionProvider } from '../../src/services/mock-drafting-provider.js';
import * as uploads from '../../src/services/document-uploads.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';

let db: Database.Database;
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'legal-council-demo-'));
  db = openDb({ path: join(directory, 'test.sqlite') });
  const spawn = exitWorker.spawnStrictV2HandshakenExitWorker;
  vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(
    (binding, command, _args, options, timeout, startup, gated, graceful) =>
      spawn(
        binding,
        command,
        [
          fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
          fileURLToPath(
            new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url),
          ),
        ],
        options,
        timeout,
        startup,
        gated,
        graceful,
      ),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  closeDb();
  await rm(directory, { recursive: true, force: true });
});

describe('demo seed', () => {
  it('creates finalized cases with correctly attributed documents and launchable configurations', async () => {
    const seeded = await seedDemo(db);
    expect(seeded.map((item) => item.case_type)).toEqual(['civil', 'penal']);
    expect(totalArticleCount(db)).toBeGreaterThan(0);
    for (const item of seeded) {
      expect(getCaseById(db, item.case_id)?.procedure_type).toBe(item.case_type);
      expect(getDossierByCaseId(db, item.case_id)).toMatchObject({ finalized: true });
      expect(getDossierByCaseId(db, item.case_id)?.facts).toContain('## [');
      expect(listRuns(db, item.case_id)).toMatchObject([
        { id: item.run_id, procedure_id: item.procedure_id, status: 'pending', cost_cap_usd: 1 },
      ]);
      const documents = listDocuments(db, item.case_id);
      expect(documents).toHaveLength(item.case_type === 'civil' ? 6 : 3);
      expect(documents.map(({ side, classification }) => [side, classification])).toEqual(
        expect.arrayContaining(
          item.case_type === 'civil'
            ? [
                ['attore', 'claim'],
                ['convenuto', 'defense'],
                ['convenuto', 'evidence'],
              ]
            : [
                ['pm', 'claim'],
                ['pm', 'testimony'],
                ['difesa', 'defense'],
              ],
        ),
      );
    }
  });

  it('is idempotent, supports selection, and creates a pending run after the previous one ends', async () => {
    const [civil] = await seedDemo(db, 'civil');
    const count = totalArticleCount(db);
    expect(await seedDemo(db, 'civil')).toMatchObject([
      { case_id: civil.case_id, run_id: civil.run_id, reused: true },
    ]);
    loadDemoCorpus(db);
    expect(totalArticleCount(db)).toBe(count);
    expect(listCases(db)).toHaveLength(1);
    const [penal] = await seedDemo(db, 'penal');
    expect(penal.case_type).toBe('penal');
    updateRun(db, civil.run_id, { status: 'completed' });
    const [reseeded] = await seedDemo(db, 'civil');
    expect(reseeded.case_id).toBe(civil.case_id);
    expect(reseeded.run_id).not.toBe(civil.run_id);
    expect(listCases(db)).toHaveLength(2);
  });

  it('does not overwrite a reopened dossier', async () => {
    const [civil] = await seedDemo(db, 'civil');
    reopenCaseDossier(db, civil.case_id);
    await expect(seedDemo(db, 'civil')).rejects.toThrow('changed or reopened');
    expect(getDossierByCaseId(db, civil.case_id)?.finalized).toBe(false);
  });

  it.each([
    ['stored', '0.25'],
    ['environment', '0.001'],
  ])(
    'creates a launchable mock run under a low %s global budget',
    async (source, budget) => {
      vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'mock');
      if (source === 'stored') setConfigValue(db, 'global_budget_usd', budget);
      else vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', budget);
      const [civil] = await seedDemo(db, 'civil');
      expect(listRuns(db, civil.case_id)[0].cost_cap_usd).toBe(Number(budget));
      const launch = await startLaunch(db, civil.run_id, { registry: new LaunchRegistry() });
      expect((await launch.done).status).toBe('completed');
    },
    30000,
  );

  it('keeps an existing pending run unchanged when the budget changes', async () => {
    vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'mock');
    const [civil] = await seedDemo(db, 'civil');
    setConfigValue(db, 'global_budget_usd', '0.25');
    const [again] = await seedDemo(db, 'civil');
    expect(again.run_id).toBe(civil.run_id);
    expect(listRuns(db, civil.case_id)[0].cost_cap_usd).toBe(1);
    await expect(startLaunch(db, civil.run_id, { registry: new LaunchRegistry() })).rejects.toThrow(
      /global budget/,
    );
  }, 30000);

  it('drafts the penal seed with the offline provider and preserves document attribution', async () => {
    setConfigValue(db, 'default_provider', 'mock');
    const [penal] = await seedDemo(db, 'penal');
    reopenCaseDossier(db, penal.case_id);
    const extract = vi.spyOn(MockExtractionProvider.prototype, 'extract');
    const fetch = vi.spyOn(globalThis, 'fetch');
    const dossier = await draftDossierWithAi(db, penal.case_id, {
      providerDisclosureConfirmed: true,
      expectedProvider: 'mock',
      expectedBaseUrl: '',
      expectedModel: 'mock',
    });
    expect(dossier.facts).toContain('frode');
    expect(extract).toHaveBeenCalledOnce();
    const context = extract.mock.calls[0][0];
    expect(context.procedureType).toBe('penal');
    expect(context.userRole).toBe('difesa');
    expect(context.documents.map((document) => document.side).sort()).toEqual([
      'difesa',
      'pm',
      'pm',
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('cleans up a failed seed so a retry can succeed', async () => {
    const upload = vi
      .spyOn(uploads, 'uploadDocumentWithText')
      .mockRejectedValueOnce(new Error('failed'));
    await expect(seedDemo(db, 'civil')).rejects.toThrow('failed');
    expect(listCases(db)).toHaveLength(0);
    upload.mockRestore();
    expect(await seedDemo(db, 'civil')).toHaveLength(1);
  });

  it('rejects invalid selection before writing', async () => {
    await expect(seedDemo(db, 'invalid' as 'all')).rejects.toThrow('case must be civil');
    expect(listCases(db)).toHaveLength(0);
    expect(totalArticleCount(db)).toBe(0);
  });
});
