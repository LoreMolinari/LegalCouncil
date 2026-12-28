import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiServer, type ApiServer } from '../../src/api/server.js';
import { closeDb, openTestDb } from '../../src/db/connection.js';
import { seedDemo } from '../../src/services/demo.js';
import { setConfigValue } from '../../src/services/settings.js';
import { MockExtractionProvider } from '../../src/services/mock-drafting-provider.js';
import { getDossierView } from '../../src/services/dossier.js';

const token = 'a'.repeat(64);
let server: ApiServer;
let base: string;
let caseId: string;
let db: ReturnType<typeof openTestDb>;

beforeAll(async () => {
  db = openTestDb();
  setConfigValue(db, 'default_provider', 'mock');
  [caseId] = (await seedDemo(db, 'penal')).map((seed) => seed.case_id);
  server = createApiServer({ db, token, logger: () => {} });
  base = (await server.listen(0)).url;
});

afterAll(async () => {
  await server?.close();
  closeDb();
});

describe('penal demo API drafting', () => {
  it('reopens and drafts the penal seed using the offline provider', async () => {
    const post = (path: string, body: unknown = {}) =>
      fetch(`${base}/api/v1/cases/${caseId}/${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await post('dossier/reopen')).status).toBe(200);
    const original = getDossierView(db, caseId);
    const refused = await post('dossier/draft', { mode: 'ai' });
    expect(refused.status).toBe(428);
    expect(JSON.stringify(await refused.json())).toContain('offline mock provider');
    const extract = vi.spyOn(MockExtractionProvider.prototype, 'extract');
    const unbound = await post('dossier/draft', {
      mode: 'ai',
      provider_disclosure_confirmed: true,
    });
    expect(unbound.status).toBe(428);
    expect(JSON.stringify(await unbound.json())).toContain('offline mock provider');
    const incompleteProvider = await post('dossier/draft', {
      mode: 'ai',
      provider_disclosure_confirmed: true,
      expected_provider: 'mock',
    });
    expect(incompleteProvider.status).toBe(400);
    const incompleteUrl = await post('dossier/draft', {
      mode: 'ai',
      provider_disclosure_confirmed: true,
      expected_base_url: '',
    });
    expect(incompleteUrl.status).toBe(400);
    const settings = await fetch(`${base}/api/v1/settings`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(((await settings.json()) as { drafting_model: string }).drafting_model).toBe('mock');
    const noModel = await post('dossier/draft', {
      mode: 'ai',
      provider_disclosure_confirmed: true,
      expected_provider: 'mock',
      expected_base_url: '',
    });
    expect(noModel.status).toBe(428);
    expect(JSON.stringify(await noModel.json())).toContain('with model mock');
    const otherModel = await post('dossier/draft', {
      mode: 'ai',
      provider_disclosure_confirmed: true,
      expected_provider: 'mock',
      expected_base_url: '',
      expected_model: 'gpt-other',
    });
    expect(otherModel.status).toBe(428);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const stale = await post('dossier/draft', {
      mode: 'ai',
      provider_disclosure_confirmed: true,
      expected_provider: 'openai',
      expected_base_url: 'https://api.openai.com/v1',
      expected_model: 'test-model',
    });
    expect(stale.status).toBe(428);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
    const staleUrl = await post('dossier/draft', {
      mode: 'ai',
      provider_disclosure_confirmed: true,
      expected_provider: 'mock',
      expected_base_url: 'https://old-proxy.example/v1',
      expected_model: 'mock',
    });
    expect(staleUrl.status).toBe(428);
    expect(extract).not.toHaveBeenCalled();
    expect(getDossierView(db, caseId)).toEqual(original);
    const drafted = await post('dossier/draft', {
      mode: 'ai',
      provider_disclosure_confirmed: true,
      expected_provider: 'mock',
      expected_base_url: '',
      expected_model: 'mock',
    });
    expect(drafted.status).toBe(200);
    expect(await drafted.json()).toMatchObject({
      dossier: { case_id: caseId, finalized: false, facts: expect.stringContaining('frode') },
    });
    expect(extract).toHaveBeenCalledOnce();
    extract.mockRestore();
  });

  it('rejects a changed destination before requiring its model or credentials', async () => {
    setConfigValue(db, 'default_provider', 'openai');
    setConfigValue(db, 'default_model', '');
    const extract = vi.spyOn(MockExtractionProvider.prototype, 'extract');
    try {
      const response = await fetch(`${base}/api/v1/cases/${caseId}/dossier/draft`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'ai',
          provider_disclosure_confirmed: true,
          expected_provider: 'mock',
          expected_base_url: '',
          expected_model: 'mock',
        }),
      });
      expect(response.status).toBe(428);
      expect(JSON.stringify(await response.json())).toContain('destination changed');
      expect(extract).not.toHaveBeenCalled();
    } finally {
      extract.mockRestore();
      setConfigValue(db, 'default_provider', 'mock');
    }
  });
});
