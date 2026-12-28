import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { closeDb, openDb } from '../../src/db/index.js';
import { MockAgentProvider } from '../../src/engine/providers/mock-provider.js';
import { calculateCallCost } from '../../src/engine/providers/cost.js';
import { MockExtractionProvider } from '../../src/services/mock-drafting-provider.js';
import { setConfigValue } from '../../src/services/settings.js';
import { createRunRecord, startLaunch } from '../../src/services/run-coordinator.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import { listOutcomes, listRunTranscript } from '../../src/services/run-reads.js';
import {
  createCaseRecord,
  uploadDocument,
  draftDossierLocally,
  draftDossierWithAi,
  finalizeCaseDossier,
  generateInsights,
} from '../../src/services/workspace.js';

let db: Database.Database;
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'legal-council-mock-provider-'));
  db = openDb({ path: join(directory, 'test.sqlite') });
  setConfigValue(db, 'default_provider', 'mock');
  setConfigValue(db, 'default_model', '');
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

describe('offline mock provider', () => {
  it('returns deterministic acts and procedure-specific rulings with zero cost', async () => {
    const provider = new MockAgentProvider();
    const request = {
      role: 'giudice',
      tier: 1,
      prompt: 'Fase: decisione\nAtto: sentenza',
      schema: 'Sentenza_civile',
    };
    const civil = await provider.callAgent(request);
    expect(await provider.callAgent(request)).toEqual(civil);
    expect(civil.content).toContain('Accoglimento simulato');
    expect(civil.costUsd).toBe(0);
    const penal = await provider.callAgent({ ...request, schema: 'Sentenza_penale' });
    expect(penal.content).toContain('Assoluzione simulata');
    expect(penal.content).not.toContain('domanda');
    expect(
      (await provider.callAgent({ ...request, schema: 'Ordinanza', prompt: 'Atto: decreto' }))
        .content,
    ).toContain('decreto');
    expect(
      calculateCallCost({
        modelId: 'mock',
        usage: { inputTokens: 500, outputTokens: 100, source: 'estimate' },
        pricingDate: '2026-11-14',
      }).totalCost,
    ).toBe(0);
  });

  it('injects a failure on the selected 1-based call', async () => {
    vi.stubEnv('LC_MOCK_FAIL_AT', '2');
    const provider = new MockAgentProvider();
    const request = { role: 'attore', tier: 2, prompt: 'Atto: memoria' };
    await expect(provider.callAgent(request)).resolves.toMatchObject({ costUsd: 0 });
    await expect(provider.callAgent(request)).rejects.toThrow('injected failure at call 2');
    await expect(provider.callAgent(request)).resolves.toMatchObject({ costUsd: 0 });
  });

  it('holds only the second call when the test gate is explicitly configured', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'legal-council-mock-gate-'));
    const gate = join(directory, 'release');
    try {
      vi.stubEnv('LC_MOCK_TEST_GATE', gate);
      const provider = new MockAgentProvider();
      const request = { role: 'attore', tier: 2, prompt: 'Atto: memoria' };
      await expect(provider.callAgent(request)).resolves.toMatchObject({ costUsd: 0 });
      let settled = false;
      const second = provider.callAgent(request).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);
      await writeFile(gate, '');
      await expect(second).resolves.toMatchObject({ costUsd: 0 });
      await rm(gate);
      await expect(provider.callAgent(request)).resolves.toMatchObject({ costUsd: 0 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('extracts source-attributed text deterministically', async () => {
    const provider = new MockExtractionProvider();
    const context = {
      procedureType: 'civil' as const,
      userRole: 'attore' as const,
      outputLanguage: 'it' as const,
      documents: [
        {
          documentId: 'document-1',
          side: 'attore' as const,
          classification: 'claim' as const,
          text: 'Contratto e fattura.',
          pageCount: 1,
        },
      ],
    };
    const response = await provider.extract(context);
    expect(await provider.extract(context)).toBe(response);
    expect(JSON.parse(response).facts).toEqual([
      { id: 'fact-1', statement: 'Contratto e fattura.', sources: [0], confidence: 'medium' },
    ]);
  });

  it.each([
    ['civil', 'attore', 'civil_ordinary', 'Accoglimento simulato'],
    ['penal', 'pubblico_accusato', 'penal_dibattimento', 'Assoluzione simulata'],
  ] as const)(
    'drafts and launches a %s case without network or credentials',
    async (type, role, procedureId, disposition) => {
      const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
      const caseId = `mock-${type}`;
      createCaseRecord(db, {
        id: caseId,
        procedure_type: type,
        role,
        proceeding_start_date: '2024-01-15',
      });
      uploadDocument(db, caseId, {
        filename: 'atto.txt',
        data: Buffer.from('Il contratto è stato sottoscritto il 15/01/2024.'),
        side: type === 'civil' ? 'attore' : 'pm',
        classification: 'claim',
      });
      await expect(
        draftDossierWithAi(db, caseId, { providerDisclosureConfirmed: false }),
      ).rejects.toThrow(/disclosure/i);
      const dossier =
        type === 'civil'
          ? await draftDossierWithAi(db, caseId, {
              providerDisclosureConfirmed: true,
              expectedProvider: 'mock',
              expectedBaseUrl: '',
              expectedModel: 'mock',
            })
          : await draftDossierLocally(db, caseId);
      expect(dossier.facts).toContain('Il contratto');
      finalizeCaseDossier(db, caseId);
      const run = createRunRecord(db, caseId, { procedureId, nRuns: 1 });
      expect(run.estimate.cost_estimate_usd).toBe(0);
      expect(run.estimate.priced_model).toBe('mock');
      expect(run.cost_cap_usd).toBeGreaterThan(0);
      const result = await (await startLaunch(db, run.id, { registry: new LaunchRegistry() })).done;
      expect(result.status).toBe('completed');
      expect(result.total_spend_usd).toBe(0);
      expect(listRunTranscript(db, run.id, 1000, 0).length).toBeGreaterThan(0);
      const outcome = listOutcomes(db, run.id)[0];
      expect(outcome.dispositivo).toContain(disposition);
      expect(outcome).toMatchObject({
        labelled_simulata: true,
        total_spend_usd: 0,
      });
      expect(generateInsights(db, caseId).run_ids).toContain(run.id);
      expect(fetch).not.toHaveBeenCalled();
    },
    30000,
  );

  it('records an injected mid-run failure', async () => {
    vi.stubEnv('LC_MOCK_FAIL_AT', '2');
    createCaseRecord(db, {
      id: 'mock-civil',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    uploadDocument(db, 'mock-civil', {
      filename: 'atto.txt',
      data: Buffer.from('Il contratto è stato sottoscritto il 15/01/2024.'),
      side: 'attore',
      classification: 'claim',
    });
    await draftDossierLocally(db, 'mock-civil');
    finalizeCaseDossier(db, 'mock-civil');
    const run = createRunRecord(db, 'mock-civil', { procedureId: 'civil_ordinary', nRuns: 1 });
    const handle = await startLaunch(db, run.id, { registry: new LaunchRegistry() });
    await expect(handle.done).rejects.toThrow(/reservation remains held/);
    expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(run.id)).toBe('running');
    expect(
      db
        .prepare('SELECT phase FROM strict_v2_call_receipts WHERE root_id = ? ORDER BY rowid')
        .pluck()
        .all(run.id),
    ).toEqual(['dispatch', 'success', 'dispatch', 'failure']);
    expect(listRunTranscript(db, run.id, 1000, 0)).toHaveLength(1);
  }, 30000);
});
