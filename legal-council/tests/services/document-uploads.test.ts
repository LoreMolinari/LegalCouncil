import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { documentsDir } from '../../src/db/paths.js';
import { closeDb, documentCount, getDocumentById, openTestDb } from '../../src/db/index.js';
import { createCaseRecord } from '../../src/services/cases.js';
import { TextParser } from '../../src/core/extractor/index.js';
import {
  readDocumentLocally,
  uploadDocument,
  uploadDocumentWithText,
} from '../../src/services/document-uploads.js';
import { ServiceError } from '../../src/services/errors.js';
import type Database from 'better-sqlite3';

let db: Database.Database;

beforeAll(() => {
  db = openTestDb();
  createCaseRecord(db, {
    id: 'upload-race-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  for (let index = 0; index < 9; index += 1) {
    uploadDocument(db, 'upload-race-case', {
      filename: `existing-${index}.txt`,
      data: Buffer.from('Existing document text.'),
      side: 'attore',
      classification: 'claim',
    });
  }
});

afterAll(async () => {
  closeDb();
  await fs.rm(`${documentsDir()}/upload-race-case`, { recursive: true, force: true });
  await fs.rm(`${documentsDir()}/upload-redact-case`, { recursive: true, force: true });
  await fs.rm(`${documentsDir()}/upload-check-case`, { recursive: true, force: true });
});

describe('unreadable uploads', () => {
  it('redacts a key that the parser message quotes', async () => {
    createCaseRecord(db, {
      id: 'upload-redact-case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    const quoted = new Error('bad text sk-proj-SecretTail12345');
    vi.spyOn(TextParser.prototype, 'hasText').mockRejectedValue(quoted);
    vi.spyOn(TextParser.prototype, 'parseBytes').mockRejectedValue(quoted);
    const failure = await uploadDocumentWithText(db, 'upload-redact-case', {
      filename: 'a.txt',
      data: Buffer.from('text'),
      side: 'attore',
      classification: 'claim',
    }).catch((err: unknown) => String(err));
    const stored = uploadDocument(db, 'upload-redact-case', {
      filename: 'b.txt',
      data: Buffer.from('text'),
      side: 'attore',
      classification: 'claim',
    });
    await expect(readDocumentLocally(getDocumentById(db, stored.id)!)).rejects.toThrow(
      'could not be read: bad text [redacted]',
    );
    vi.restoreAllMocks();
    expect(failure).toContain('could not be read: bad text [redacted]');
    expect(failure).not.toContain('SecretTail');
  });
});

describe('text uploads', () => {
  it('check for text without parsing the whole file', async () => {
    createCaseRecord(db, {
      id: 'upload-check-case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    const parse = vi.spyOn(TextParser.prototype, 'parseBytes');
    const upload = (filename: string, data: Buffer) =>
      uploadDocumentWithText(db, 'upload-check-case', {
        filename,
        data,
        side: 'attore',
        classification: 'claim',
      });
    await upload('atto.txt', Buffer.from('Testo.'));
    await expect(upload('vuoto.txt', Buffer.from(' \n '))).rejects.toThrow('no extractable text');
    expect(parse).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(documentCount(db, 'upload-check-case')).toBe(1);
  });
});

describe('concurrent document uploads', () => {
  it('enforces the case document limit at commit and leaves no file for the refused upload', async () => {
    const results = await Promise.allSettled(
      ['first.txt', 'second.txt'].map((filename) =>
        uploadDocumentWithText(db, 'upload-race-case', {
          filename,
          data: Buffer.from(`Uploaded document ${filename}.`),
          side: 'attore',
          classification: 'claim',
        }),
      ),
    );
    const accepted = results.filter((result) => result.status === 'fulfilled');
    const refused = results.filter((result) => result.status === 'rejected');

    expect(accepted).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toBeInstanceOf(ServiceError);
    expect(refused[0]?.reason).toMatchObject({ code: 'conflict' });
    expect(documentCount(db, 'upload-race-case')).toBe(10);
    const files = await fs.readdir(`${documentsDir()}/upload-race-case`);
    expect(files).toHaveLength(10);
  });
});

describe('reading a stored document', () => {
  it('asks the user to upload again when the managed file is missing', async () => {
    createCaseRecord(db, {
      id: 'upload-missing-file-case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    const view = uploadDocument(db, 'upload-missing-file-case', {
      filename: 'gone.txt',
      data: Buffer.from('Text that will be lost.'),
      side: 'attore',
      classification: 'claim',
    });
    const doc = getDocumentById(db, view.id)!;
    await fs.rm(doc.file_path);

    const failure = await readDocumentLocally(doc).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(ServiceError);
    expect(failure).toMatchObject({
      code: 'precondition',
      message: expect.stringMatching(/upload it again/i),
    });
    expect((failure as Error).message).not.toContain(doc.file_path);
    await fs.rm(`${documentsDir()}/upload-missing-file-case`, { recursive: true, force: true });
  });
});
