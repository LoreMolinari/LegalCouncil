import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type Database from 'better-sqlite3';
import { documentsDir } from '../../src/db/paths.js';
import { closeDb, getDocumentById, listDocuments, openTestDb } from '../../src/db/index.js';
import { createCaseRecord, deleteCaseRecord } from '../../src/services/cases.js';
import {
  readDocumentLocally,
  uploadDocument,
  uploadDocumentWithText,
} from '../../src/services/document-uploads.js';
import { deleteDocumentRecord } from '../../src/services/documents.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';

const fixedUuid = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('../../src/db/utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/utils.js')>();
  return { ...actual, generateUuid: () => fixedUuid.value ?? actual.generateUuid() };
});

let db: Database.Database;
const outside = mkdtempSync(join(tmpdir(), 'lc-write-outside-'));
const input = (filename: string) => ({
  filename,
  data: Buffer.from('Managed document text.'),
  side: 'attore',
  classification: 'claim',
});

function newCase(id: string): void {
  createCaseRecord(db, {
    id,
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
}

/** Move the case folder outside and leave a link to it in its place. */
async function linkCaseFolder(caseId: string): Promise<string> {
  const folder = join(documentsDir(), caseId);
  const moved = join(outside, caseId);
  await fs.rename(folder, moved);
  await fs.symlink(moved, folder, 'dir');
  return moved;
}

beforeAll(() => {
  db = openTestDb();
});

afterEach(() => {
  fixedUuid.value = undefined;
  vi.unstubAllEnvs();
});

afterAll(() => {
  closeDb();
  rmSync(documentsDir(), { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('managed file writes and removals', () => {
  it('refuses an upload into a case folder reached through a link', async () => {
    newCase('write-linked-folder');
    uploadDocument(db, 'write-linked-folder', input('first.txt'));
    const moved = await linkCaseFolder('write-linked-folder');

    expect(() => uploadDocument(db, 'write-linked-folder', input('sync.txt'))).toThrow(
      /symbolic links/,
    );
    await expect(
      uploadDocumentWithText(db, 'write-linked-folder', input('async.txt')),
    ).rejects.toMatchObject({ code: 'validation' });
    expect(await fs.readdir(moved)).toHaveLength(1);
    expect(listDocuments(db, 'write-linked-folder')).toHaveLength(1);
  });

  it('creates and removes no folder through a linked documents folder', async () => {
    newCase('linked-root-upload');
    newCase('linked-root-delete');
    const root = documentsDir();
    const parked = `${root}-parked`;
    const elsewhere = join(outside, 'linked-root');
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(join(elsewhere, 'linked-root-delete'), { recursive: true });
    await fs.rename(root, parked);
    await fs.symlink(elsewhere, root, 'dir');
    try {
      expect(() => uploadDocument(db, 'linked-root-upload', input('a.txt'))).toThrow(
        /symbolic links/,
      );
      await expect(
        uploadDocumentWithText(db, 'linked-root-upload', input('a.txt')),
      ).rejects.toThrow(/symbolic links/);
      expect(existsSync(join(elsewhere, 'linked-root-upload'))).toBe(false);
      await deleteCaseRecord(db, 'linked-root-delete', new LaunchRegistry());
      expect(existsSync(join(elsewhere, 'linked-root-delete'))).toBe(true);
    } finally {
      await fs.rm(root, { force: true });
      await fs.rename(parked, root);
    }
  });

  it('creates nothing through a linked data folder', async () => {
    newCase('linked-data');
    const home = mkdtempSync(join(outside, 'home-'));
    const elsewhere = mkdtempSync(join(outside, 'elsewhere-'));
    await fs.symlink(elsewhere, join(home, '.legal-council'), 'dir');
    vi.stubEnv('HOME', home);
    expect(() => uploadDocument(db, 'linked-data', input('a.txt'))).toThrow(/symbolic links/);
    await expect(uploadDocumentWithText(db, 'linked-data', input('a.txt'))).rejects.toThrow(
      /symbolic links/,
    );
    expect(await fs.readdir(elsewhere)).toEqual([]);
  });

  it.each(['.legal-council', join('.legal-council', 'documents')])(
    'refuses an upload when %s is a dangling link, and creates nothing',
    async (linked) => {
      const caseId = `dangling-${basename(linked).replace('.', '')}`;
      newCase(caseId);
      const home = mkdtempSync(join(outside, 'home-'));
      const missing = join(outside, `missing-${basename(linked)}`);
      await fs.mkdir(join(home, linked, '..'), { recursive: true });
      await fs.symlink(missing, join(home, linked), 'dir');
      vi.stubEnv('HOME', home);
      const refusal = {
        code: 'validation',
        message: expect.stringContaining('must not contain symbolic links'),
      };
      expect(() => uploadDocument(db, caseId, input('a.txt'))).toThrow(
        expect.objectContaining(refusal),
      );
      await expect(uploadDocumentWithText(db, caseId, input('a.txt'))).rejects.toMatchObject(
        refusal,
      );
      expect(existsSync(missing)).toBe(false);
      expect(listDocuments(db, caseId)).toHaveLength(0);
    },
  );

  it('never writes through an existing file or link at the target', async () => {
    newCase('write-planted-link');
    fixedUuid.value = '00000000-0000-4000-8000-000000000001';
    const folder = join(documentsDir(), 'write-planted-link');
    const planted = join(outside, 'planted.txt');
    await fs.writeFile(planted, 'Outside file.');
    await fs.mkdir(folder, { recursive: true });
    await fs.symlink(planted, join(folder, `doc-${fixedUuid.value}-claim.txt`));

    expect(() => uploadDocument(db, 'write-planted-link', input('claim.txt'))).toThrow();
    await expect(
      uploadDocumentWithText(db, 'write-planted-link', input('claim.txt')),
    ).rejects.toThrow();
    expect(await fs.readFile(planted, 'utf8')).toBe('Outside file.');
    expect(listDocuments(db, 'write-planted-link')).toHaveLength(0);
  });

  it('uploads under a home alias before the documents folder exists', async () => {
    const home = join(outside, 'home');
    const alias = join(outside, 'home-alias');
    await fs.mkdir(home);
    await fs.symlink(home, alias, 'dir');
    vi.stubEnv('HOME', alias);
    newCase('write-home-alias');
    expect(existsSync(documentsDir())).toBe(false);

    const view = await uploadDocumentWithText(db, 'write-home-alias', input('claim.txt'));
    const synced = uploadDocument(db, 'write-home-alias', input('other.txt'));

    for (const id of [view.id, synced.id]) {
      const doc = getDocumentById(db, id)!;
      expect(doc.file_path.startsWith(join(documentsDir(), 'write-home-alias'))).toBe(true);
      await expect(readDocumentLocally(doc)).resolves.toMatchObject({
        text: 'Managed document text.',
      });
    }
    await deleteDocumentRecord(db, 'write-home-alias', view.id);
    expect(existsSync(getDocumentById(db, synced.id)!.file_path)).toBe(true);
    expect(await fs.readdir(join(home, '.legal-council', 'documents', 'write-home-alias'))).toEqual(
      [basename(getDocumentById(db, synced.id)!.file_path)],
    );
  });

  it('refuses to delete a document whose case folder is reached through a link', async () => {
    newCase('delete-linked-folder');
    const view = uploadDocument(db, 'delete-linked-folder', input('claim.txt'));
    const moved = await linkCaseFolder('delete-linked-folder');

    await expect(deleteDocumentRecord(db, 'delete-linked-folder', view.id)).rejects.toMatchObject({
      code: 'validation',
    });
    expect(getDocumentById(db, view.id)).toBeDefined();
    expect(await fs.readdir(moved)).toHaveLength(1);
  });

  it('erases a case without removing files through a linked case folder', async () => {
    newCase('erase-linked-folder');
    uploadDocument(db, 'erase-linked-folder', input('claim.txt'));
    const moved = await linkCaseFolder('erase-linked-folder');
    const log = vi.fn();

    await deleteCaseRecord(db, 'erase-linked-folder', new LaunchRegistry(), log);

    expect(await fs.readdir(moved)).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/Could not remove \d+ managed file/));
  });
});
