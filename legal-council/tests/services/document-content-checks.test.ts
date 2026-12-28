import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { closeDb, documentCount, openTestDb } from '../../src/db/index.js';
import { createDocument } from '../../src/db/documents.js';
import { documentsDir } from '../../src/db/paths.js';
import { createCaseRecord } from '../../src/services/cases.js';
import { uploadDocument, uploadDocumentWithText } from '../../src/services/document-uploads.js';
import { updateDocumentRecord } from '../../src/services/documents.js';
import { draftDossierWithAi } from '../../src/services/dossier.js';
import { setConfigValue } from '../../src/services/settings.js';
import { pdfWithRepeatedKids } from '../core/extractor/pdf-fixtures.js';

let db: Database.Database;
const caseIds: string[] = [];

function newCase(id: string, procedure: 'civil' | 'penal'): string {
  caseIds.push(id);
  createCaseRecord(db, {
    id,
    procedure_type: procedure,
    role: procedure === 'civil' ? 'attore' : 'difesa',
    proceeding_start_date: '2024-01-15',
  });
  return id;
}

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
    caseIds.map((id) => fs.rm(join(documentsDir(), id), { recursive: true, force: true })),
  );
});

const text = (filename: string, data: Buffer, side = 'attore') => ({
  filename,
  data,
  side,
  classification: 'claim',
});

describe('upload content checks', () => {
  it('refuses a hostile PDF page tree with a validation error and stores nothing', async () => {
    const caseId = newCase('content-hostile-pdf', 'civil');
    const started = Date.now();
    await expect(
      uploadDocumentWithText(db, caseId, text('bomb.pdf', pdfWithRepeatedKids(20_000))),
    ).rejects.toMatchObject({ code: 'validation', message: expect.stringMatching(/3000 pages/) });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(documentCount(db, caseId)).toBe(0);
  }, 20_000);

  it('accepts a UTF-16 text file with a byte order mark', async () => {
    const caseId = newCase('content-utf16', 'civil');
    const data = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('Atto di citazione.', 'utf16le'),
    ]);
    const view = await uploadDocumentWithText(db, caseId, text('atto.txt', data));
    expect(view.filename).toBe('atto.txt');
    expect(documentCount(db, caseId)).toBe(1);
  });

  it('refuses binary data after a long text prefix, and a UTF-32 file', async () => {
    const caseId = newCase('content-late-binary', 'civil');
    const late = Buffer.concat([Buffer.from('Testo. '.repeat(400)), Buffer.from([0, 1, 2])]);
    // UTF-32LE starts with the UTF-16LE mark followed by two NUL bytes.
    const utf32 = Buffer.from([0xff, 0xfe, 0, 0, 0x41, 0, 0, 0]);
    for (const data of [late, utf32]) {
      expect(() => uploadDocument(db, caseId, text('atto.txt', data))).toThrow(/does not match/);
    }
    expect(documentCount(db, caseId)).toBe(0);
  });
});

describe('document side and procedure type', () => {
  it('refuses a penal side on a civil case at upload and at update', async () => {
    const caseId = newCase('content-civil-side', 'civil');
    await expect(
      uploadDocumentWithText(db, caseId, text('pm.txt', Buffer.from('Testo.'), 'pm')),
    ).rejects.toMatchObject({ code: 'validation', message: expect.stringContaining('civil') });
    expect(() => uploadDocument(db, caseId, text('pm.txt', Buffer.from('Testo.'), 'pm'))).toThrow(
      /civil/,
    );
    const doc = uploadDocument(db, caseId, text('ok.txt', Buffer.from('Testo.')));
    expect(() => updateDocumentRecord(db, caseId, doc.id, { side: 'pm' })).toThrow(/civil/);
    expect(updateDocumentRecord(db, caseId, doc.id, { side: 'convenuto' }).side).toBe('convenuto');
  });

  it('accepts penal sides on a penal case and refuses civil ones', async () => {
    const caseId = newCase('content-penal-side', 'penal');
    const doc = uploadDocument(db, caseId, text('pm.txt', Buffer.from('Testo.'), 'pm'));
    expect(doc.side).toBe('pm');
    expect(() => updateDocumentRecord(db, caseId, doc.id, { side: 'attore' })).toThrow(/penal/);
  });
});

describe('AI drafting failures', () => {
  const confirmed = {
    providerDisclosureConfirmed: true,
    expectedProvider: 'openai',
    expectedBaseUrl: 'https://api.openai.com/v1',
    expectedModel: 'test-model',
  };

  function useOpenAi() {
    setConfigValue(db, 'default_provider', 'openai');
    setConfigValue(db, 'default_model', 'test-model');
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
  }

  it('reports the provider error, with key-shaped strings redacted', async () => {
    const caseId = newCase('content-ai-auth', 'civil');
    uploadDocument(db, caseId, text('a.txt', Buffer.from('Testo del documento.')));
    useOpenAi();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"error":"Incorrect API key provided: sk-proj-abcdefghijklmnop"}', {
        status: 401,
      }),
    );
    const failure = await draftDossierWithAi(db, caseId, confirmed).catch((err: unknown) => err);
    expect(failure).toMatchObject({ message: expect.stringContaining('HTTP 401') });
    expect(String((failure as Error).message)).toContain('Incorrect API key');
    expect(String((failure as Error).message)).not.toContain('sk-proj-abcdefghijklmnop');
  });

  it('reports a side attribution error without the stored file path', async () => {
    const caseId = newCase('content-ai-side', 'civil');
    const dir = join(documentsDir(), caseId);
    await fs.mkdir(dir, { recursive: true });
    const filePath = join(dir, 'doc-legacy-old.txt');
    await fs.writeFile(filePath, 'Testo del documento.');
    // A document stored before the side check existed.
    createDocument(db, {
      id: 'doc-legacy',
      case_id: caseId,
      file_path: filePath,
      side: 'pm',
      classification: 'claim',
      size_bytes: 20,
    });
    useOpenAi();
    const fetch = vi.spyOn(globalThis, 'fetch');
    const failure = await draftDossierWithAi(db, caseId, confirmed).catch((err: unknown) => err);
    expect(failure).toMatchObject({
      code: 'validation',
      message: expect.stringContaining('invalid side "pm" for civil procedure'),
    });
    expect(String((failure as Error).message)).toContain('old.txt');
    expect(String((failure as Error).message)).not.toContain(dir);
    expect(fetch).not.toHaveBeenCalled();
  });
});
