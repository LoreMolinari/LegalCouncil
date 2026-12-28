import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { closeDb, openTestDb } from '../../src/db/index.js';
import { documentsDir } from '../../src/db/paths.js';
import {
  editDossier,
  finalizeCaseDossier,
  createCaseRecord,
} from '../../src/services/workspace.js';
import {
  draftDossierLocally,
  draftDossierWithAi,
  getDossierView,
} from '../../src/services/dossier.js';
import { deleteDocumentRecord, updateDocumentRecord } from '../../src/services/documents.js';
import { setConfigValue } from '../../src/services/settings.js';
import { setAppState } from '../../src/db/app-state.js';
import * as uploads from '../../src/services/document-uploads.js';

let db: Database.Database;
const createdCaseIds: string[] = [];

beforeAll(() => {
  db = openTestDb();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  closeDb();
  await Promise.all(
    createdCaseIds.map((caseId) =>
      fs.rm(`${documentsDir()}/${caseId}`, { recursive: true, force: true }),
    ),
  );
});

async function createDraftableCase(caseId: string): Promise<string> {
  createdCaseIds.push(caseId);
  createCaseRecord(db, {
    id: caseId,
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  const document = await uploads.uploadDocumentWithText(db, caseId, {
    filename: 'evidence.txt',
    data: Buffer.from('Evidence text for the dossier.'),
    side: 'attore',
    classification: 'claim',
  });
  editDossier(db, caseId, { facts: 'Reviewed facts.' });
  return document.id;
}

function pauseDocumentRead(readFailure?: Error) {
  let signalReadStarted!: () => void;
  let continueRead!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    signalReadStarted = resolve;
  });
  const readGate = new Promise<void>((resolve) => {
    continueRead = resolve;
  });
  vi.spyOn(uploads, 'readDocumentLocally').mockImplementation(async (doc) => {
    signalReadStarted();
    await readGate;
    if (readFailure) throw readFailure;
    return {
      documentId: doc.id,
      side: doc.side,
      classification: doc.classification,
      text: 'Extracted evidence.',
      pageCount: 1,
    };
  });
  return { readStarted, continueRead };
}

function startPausedAiDraft(caseId: string) {
  setConfigValue(db, 'default_provider', 'openai');
  setConfigValue(db, 'default_model', 'test-model');
  vi.stubEnv('OPENAI_API_KEY', 'sk-test');
  const gate = pauseAiResponse();
  const drafting = draftDossierWithAi(db, caseId, {
    providerDisclosureConfirmed: true,
    expectedProvider: 'openai',
    expectedBaseUrl: 'https://api.openai.com/v1',
    expectedModel: 'test-model',
  });
  return { ...gate, drafting };
}

function pauseAiResponse() {
  let signalRequestStarted!: () => void;
  let continueResponse!: () => void;
  const requestStarted = new Promise<void>((resolve) => {
    signalRequestStarted = resolve;
  });
  const responseGate = new Promise<void>((resolve) => {
    continueResponse = resolve;
  });
  const extraction = JSON.stringify({
    parties: [],
    facts: [{ id: 'f1', statement: 'AI draft fact.', sources: [0], confidence: 'high' }],
    issues: [],
    timeline: [],
    evidence: [],
    lawReferences: [],
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    signalRequestStarted();
    await responseGate;
    return Response.json({ choices: [{ message: { content: extraction } }] });
  });
  return { requestStarted, continueResponse };
}

it.each([
  { summary: 'No extraction' },
  { facts: [], issues: [], timeline: [] },
  { facts: [{ statement: 'New fact' }], issues: ['Malformed issue'], timeline: [] },
])('preserves reviewed text when the AI draft is incomplete: %j', async (extraction) => {
  const caseId = `dossier-incomplete-${createdCaseIds.length}`;
  await createDraftableCase(caseId);
  const before = getDossierView(db, caseId);
  setConfigValue(db, 'default_provider', 'openai');
  setConfigValue(db, 'default_model', 'test-model');
  vi.stubEnv('OPENAI_API_KEY', 'sk-test');
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ choices: [{ message: { content: JSON.stringify(extraction) } }] }),
  );

  await expect(
    draftDossierWithAi(db, caseId, {
      providerDisclosureConfirmed: true,
      expectedProvider: 'openai',
      expectedBaseUrl: 'https://api.openai.com/v1',
      expectedModel: 'test-model',
    }),
  ).rejects.toMatchObject({ code: 'precondition' });
  expect(getDossierView(db, caseId)).toEqual(before);
});

describe('dossier drafting races', () => {
  it('refuses missing or incomplete destination terms without extracting or updating', async () => {
    const caseId = 'dossier-unbound-consent';
    await createDraftableCase(caseId);
    setConfigValue(db, 'default_provider', 'mock');
    const read = vi.spyOn(uploads, 'readDocumentLocally');
    const fetch = vi.spyOn(globalThis, 'fetch');
    for (const options of [
      { providerDisclosureConfirmed: true },
      { providerDisclosureConfirmed: true, expectedProvider: 'mock' },
      { providerDisclosureConfirmed: true, expectedBaseUrl: '' },
      { providerDisclosureConfirmed: true, expectedProvider: '', expectedBaseUrl: '' },
    ]) {
      await expect(draftDossierWithAi(db, caseId, options)).rejects.toMatchObject({
        code: 'consent_required',
        message: expect.stringContaining('offline mock provider'),
      });
    }
    expect(read).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(getDossierView(db, caseId).facts).toBe('Reviewed facts.');
  });

  it('rejects a changed proxy destination before sending document text', async () => {
    const caseId = 'dossier-destination-change';
    await createDraftableCase(caseId);
    setConfigValue(db, 'default_provider', 'litellm');
    setConfigValue(db, 'default_model', 'test-model');
    setConfigValue(db, 'litellm_base_url', 'https://new-proxy.example/v1');
    const fetch = vi.spyOn(globalThis, 'fetch');

    await expect(
      draftDossierWithAi(db, caseId, {
        providerDisclosureConfirmed: true,
        expectedProvider: 'litellm',
        expectedBaseUrl: 'https://old-proxy.example/v1',
        expectedModel: 'test-model',
      }),
    ).rejects.toMatchObject({ code: 'consent_required' });
    expect(fetch).not.toHaveBeenCalled();
    expect(getDossierView(db, caseId).facts).toBe('Reviewed facts.');
  });

  it('refuses a stored proxy URL with a fragment before sending document text', async () => {
    const caseId = 'dossier-stored-url-fragment';
    await createDraftableCase(caseId);
    setConfigValue(db, 'default_provider', 'litellm');
    setConfigValue(db, 'default_model', 'test-model');
    // Stored directly, as an earlier build could have stored it.
    setAppState(db, 'config.litellm_base_url', 'http://127.0.0.1:4000/admin/x#');
    const fetch = vi.spyOn(globalThis, 'fetch');

    await expect(
      draftDossierWithAi(db, caseId, {
        providerDisclosureConfirmed: true,
        expectedProvider: 'litellm',
        expectedBaseUrl: 'http://127.0.0.1:4000/admin/x#',
        expectedModel: 'test-model',
      }),
    ).rejects.toMatchObject({ code: 'validation' });
    expect(fetch).not.toHaveBeenCalled();
    expect(getDossierView(db, caseId).facts).toBe('Reviewed facts.');
  });

  it('does not overwrite a dossier finalized while local drafting is reading documents', async () => {
    const caseId = 'dossier-finalize-race';
    await createDraftableCase(caseId);
    const { readStarted, continueRead } = pauseDocumentRead();

    const drafting = draftDossierLocally(db, caseId);
    await readStarted;
    finalizeCaseDossier(db, caseId);
    continueRead();

    await expect(drafting).rejects.toMatchObject({ code: 'conflict' });
    expect(getDossierView(db, caseId)).toMatchObject({
      facts: 'Reviewed facts.',
      finalized: true,
    });
  });

  it('does not overwrite a dossier finalized while AI drafting waits for the provider', async () => {
    const caseId = 'dossier-ai-finalize-race';
    await createDraftableCase(caseId);
    const { requestStarted, continueResponse, drafting } = startPausedAiDraft(caseId);
    await requestStarted;
    finalizeCaseDossier(db, caseId);
    continueResponse();

    await expect(drafting).rejects.toMatchObject({ code: 'conflict' });
    expect(getDossierView(db, caseId)).toMatchObject({
      facts: 'Reviewed facts.',
      finalized: true,
    });
  });

  it('does not overwrite a human edit made while local drafting is in progress', async () => {
    const caseId = 'dossier-edit-race';
    await createDraftableCase(caseId);
    const { readStarted, continueRead } = pauseDocumentRead();

    const drafting = draftDossierLocally(db, caseId);
    await readStarted;
    editDossier(db, caseId, { facts: 'New human-reviewed facts.' });
    continueRead();

    await expect(drafting).rejects.toMatchObject({ code: 'conflict' });
    expect(getDossierView(db, caseId).facts).toBe('New human-reviewed facts.');
  });

  it('does not overwrite a human edit made while AI drafting waits for the provider', async () => {
    const caseId = 'dossier-ai-edit-race';
    await createDraftableCase(caseId);
    const { requestStarted, continueResponse, drafting } = startPausedAiDraft(caseId);

    await requestStarted;
    editDossier(db, caseId, { facts: 'New human-reviewed facts.' });
    continueResponse();

    await expect(drafting).rejects.toMatchObject({ code: 'conflict' });
    expect(getDossierView(db, caseId).facts).toBe('New human-reviewed facts.');
  });

  it('does not save a draft when AI case inputs change during extraction', async () => {
    const caseId = 'dossier-ai-case-input-race';
    await createDraftableCase(caseId);
    const { requestStarted, continueResponse, drafting } = startPausedAiDraft(caseId);

    await requestStarted;
    db.prepare('UPDATE cases SET role = ? WHERE id = ?').run('convenuto', caseId);
    continueResponse();

    await expect(drafting).rejects.toMatchObject({ code: 'conflict' });
    expect(getDossierView(db, caseId).facts).toBe('Reviewed facts.');
  });

  it('does not save a draft when source document metadata changes during AI extraction', async () => {
    const caseId = 'dossier-ai-document-edit-race';
    const documentId = await createDraftableCase(caseId);
    const { requestStarted, continueResponse, drafting } = startPausedAiDraft(caseId);

    await requestStarted;
    updateDocumentRecord(db, caseId, documentId, { side: 'convenuto' });
    continueResponse();

    await expect(drafting).rejects.toMatchObject({ code: 'conflict' });
    expect(getDossierView(db, caseId).facts).toBe('Reviewed facts.');
  });

  it('does not save a draft when a source document is deleted during AI extraction', async () => {
    const caseId = 'dossier-ai-document-delete-race';
    const documentId = await createDraftableCase(caseId);
    const { requestStarted, continueResponse, drafting } = startPausedAiDraft(caseId);

    await requestStarted;
    await deleteDocumentRecord(db, caseId, documentId);
    continueResponse();

    await expect(drafting).rejects.toMatchObject({ code: 'conflict' });
    expect(getDossierView(db, caseId).facts).toBe('Reviewed facts.');
  });

  it('does not save a draft when source document metadata changes during extraction', async () => {
    const caseId = 'dossier-document-edit-race';
    const documentId = await createDraftableCase(caseId);
    const { readStarted, continueRead } = pauseDocumentRead();

    const drafting = draftDossierLocally(db, caseId);
    await readStarted;
    updateDocumentRecord(db, caseId, documentId, { side: 'convenuto' });
    continueRead();

    await expect(drafting).rejects.toMatchObject({ code: 'conflict' });
    expect(getDossierView(db, caseId).facts).toBe('Reviewed facts.');
  });

  it('does not save a draft when a source document is deleted during extraction', async () => {
    const caseId = 'dossier-document-delete-race';
    const documentId = await createDraftableCase(caseId);
    const { readStarted, continueRead } = pauseDocumentRead(new Error('ENOENT: file deleted'));

    const drafting = draftDossierLocally(db, caseId);
    await readStarted;
    await deleteDocumentRecord(db, caseId, documentId);
    continueRead();

    await expect(drafting).rejects.toMatchObject({ code: 'conflict' });
    expect(getDossierView(db, caseId).facts).toBe('Reviewed facts.');
  });

  it('does not edit or delete documents after finalization', async () => {
    const caseId = 'dossier-document-lock';
    const documentId = await createDraftableCase(caseId);
    finalizeCaseDossier(db, caseId);

    expect(() => updateDocumentRecord(db, caseId, documentId, { side: 'convenuto' })).toThrow(
      /dossier is finalized/,
    );
    await expect(deleteDocumentRecord(db, caseId, documentId)).rejects.toMatchObject({
      code: 'conflict',
    });
  });
});

describe('AI drafting containment', () => {
  it('extracts the text of a regular managed document with the offline provider', async () => {
    const caseId = 'dossier-ai-managed-document';
    await createDraftableCase(caseId);
    setConfigValue(db, 'default_provider', 'mock');

    await expect(
      draftDossierWithAi(db, caseId, {
        providerDisclosureConfirmed: true,
        expectedProvider: 'mock',
        expectedBaseUrl: '',
        expectedModel: 'mock',
      }),
    ).resolves.toMatchObject({ facts: 'Evidence text for the dossier.' });
  });

  it('refuses a stored path outside the managed directory before sending any text', async () => {
    const caseId = 'dossier-ai-outside-path';
    const documentId = await createDraftableCase(caseId);
    const outside = await fs.mkdtemp(join(tmpdir(), 'lc-ai-outside-'));
    const fixture = join(outside, 'fixture.txt');
    await fs.writeFile(fixture, 'Outside fixture text.');
    db.prepare('UPDATE documents SET file_path = ? WHERE id = ?').run(fixture, documentId);
    setConfigValue(db, 'default_provider', 'openai');
    setConfigValue(db, 'default_model', 'test-model');
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected dispatch'));

    await expect(
      draftDossierWithAi(db, caseId, {
        providerDisclosureConfirmed: true,
        expectedProvider: 'openai',
        expectedBaseUrl: 'https://api.openai.com/v1',
        expectedModel: 'test-model',
      }),
    ).rejects.toMatchObject({
      code: 'validation',
      message: expect.stringMatching(/outside the managed documents directory/),
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(getDossierView(db, caseId).facts).toBe('Reviewed facts.');
    await fs.rm(outside, { recursive: true, force: true });
  });

  it.each(['link', 'directory'])(
    'does not dispatch even the valid documents when another source is a %s',
    async (kind) => {
      const caseId = `dossier-ai-nonregular-${kind}`;
      await createDraftableCase(caseId);
      const source = await uploads.uploadDocumentWithText(db, caseId, {
        filename: 'second.txt',
        data: Buffer.from('Benign second fixture.'),
        side: 'attore',
        classification: 'claim',
      });
      const path = join(documentsDir(), caseId, `${source.id}-second.txt`);
      const fixture = join(documentsDir(), caseId, 'fixture.txt');
      await fs.rename(path, fixture);
      if (kind === 'link') await fs.symlink(fixture, path);
      else await fs.mkdir(path);
      setConfigValue(db, 'default_provider', 'openai');
      setConfigValue(db, 'default_model', 'test-model');
      vi.stubEnv('OPENAI_API_KEY', 'sk-test');
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('Unexpected dispatch'));

      await expect(
        draftDossierWithAi(db, caseId, {
          providerDisclosureConfirmed: true,
          expectedProvider: 'openai',
          expectedBaseUrl: 'https://api.openai.com/v1',
          expectedModel: 'test-model',
        }),
      ).rejects.toMatchObject({ code: 'validation' });
      expect(fetch).not.toHaveBeenCalled();
      expect(getDossierView(db, caseId).facts).toBe('Reviewed facts.');
    },
  );
});

describe('AI drafting model binding', () => {
  it('refuses a draft confirmed for another model than the effective one', async () => {
    const caseId = 'dossier-ai-model-override';
    await createDraftableCase(caseId);
    setConfigValue(db, 'default_provider', 'openai');
    setConfigValue(db, 'default_model', 'test-model');
    vi.stubEnv('LEGAL_COUNCIL_MODEL', 'override-model');
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    const fetch = vi.spyOn(globalThis, 'fetch');

    await expect(
      draftDossierWithAi(db, caseId, {
        providerDisclosureConfirmed: true,
        expectedProvider: 'openai',
        expectedBaseUrl: 'https://api.openai.com/v1',
      }),
    ).rejects.toMatchObject({
      code: 'consent_required',
      message: expect.stringContaining('model override-model'),
    });
    await expect(
      draftDossierWithAi(db, caseId, {
        providerDisclosureConfirmed: true,
        expectedProvider: 'openai',
        expectedBaseUrl: 'https://api.openai.com/v1',
        expectedModel: 'test-model',
      }),
    ).rejects.toMatchObject({ code: 'consent_required' });
    expect(fetch).not.toHaveBeenCalled();
    expect(getDossierView(db, caseId).facts).toBe('Reviewed facts.');
  });

  it('calls the effective model when the confirmation names it', async () => {
    const caseId = 'dossier-ai-model-bound';
    await createDraftableCase(caseId);
    setConfigValue(db, 'default_provider', 'openai');
    setConfigValue(db, 'default_model', 'test-model');
    vi.stubEnv('LEGAL_COUNCIL_MODEL', 'override-model');
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    const extraction = JSON.stringify({
      parties: [],
      facts: [{ id: 'f1', statement: 'AI draft fact.', sources: [0], confidence: 'high' }],
      issues: [],
      timeline: [],
      evidence: [],
      lawReferences: [],
    });
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ choices: [{ message: { content: extraction } }] }));

    await draftDossierWithAi(db, caseId, {
      providerDisclosureConfirmed: true,
      expectedProvider: 'openai',
      expectedBaseUrl: 'https://api.openai.com/v1',
      expectedModel: 'override-model',
    });
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body)) as { model: string };
    expect(body.model).toBe('override-model');
  });
});

describe('concurrent AI drafts', () => {
  it('refuses a second AI draft of the same case while one is running, then allows it again', async () => {
    const caseId = 'dossier-ai-concurrent';
    await createDraftableCase(caseId);
    const { requestStarted, continueResponse, drafting } = startPausedAiDraft(caseId);
    await requestStarted;
    const options = {
      providerDisclosureConfirmed: true,
      expectedProvider: 'openai',
      expectedBaseUrl: 'https://api.openai.com/v1',
      expectedModel: 'test-model',
    };

    await expect(draftDossierWithAi(db, caseId, options)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    continueResponse();
    await expect(drafting).resolves.toMatchObject({ facts: 'AI draft fact.' });

    await expect(draftDossierWithAi(db, caseId, options)).resolves.toMatchObject({
      facts: 'AI draft fact.',
    });
  });
});
