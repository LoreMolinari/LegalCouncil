import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type Database from 'better-sqlite3';
import { documentsDir } from '../../src/db/paths.js';
import { closeDb, listDocuments, openTestDb } from '../../src/db/index.js';
import { createCaseRecord } from '../../src/services/cases.js';
import { readDocumentLocally, uploadDocument } from '../../src/services/document-uploads.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, open: vi.fn(actual.open) };
});

let db: Database.Database;
const outside = mkdtempSync(join(tmpdir(), 'lc-outside-'));

beforeAll(() => {
  db = openTestDb();
  createCaseRecord(db, {
    id: 'read-containment-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  uploadDocument(db, 'read-containment-case', {
    filename: 'claim.txt',
    data: Buffer.from('Managed document text.'),
    side: 'attore',
    classification: 'claim',
  });
});

afterAll(() => {
  closeDb();
  rmSync(join(documentsDir(), 'read-containment-case'), { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('readDocumentLocally containment', () => {
  it('reads a document stored inside the managed directory', async () => {
    const [doc] = listDocuments(db, 'read-containment-case');
    const parsed = await readDocumentLocally(doc!);
    expect(parsed.text).toBe('Managed document text.');
  });

  it('refuses a stored path outside the managed directory before reading it', async () => {
    const [doc] = listDocuments(db, 'read-containment-case');
    const fixture = join(outside, 'fixture.txt');
    writeFileSync(fixture, 'Outside fixture text.');
    for (const file_path of [fixture, join(documentsDir(), '..', 'fixture.txt')]) {
      await expect(readDocumentLocally({ ...doc!, file_path })).rejects.toMatchObject({
        code: 'validation',
        message: expect.stringMatching(/outside the managed documents directory/),
      });
    }
  });

  it('refuses links and directories before opening the document', async () => {
    const [doc] = listDocuments(db, 'read-containment-case');
    const directory = join(documentsDir(), 'read-containment-case');
    const leafLink = join(directory, 'leaf-link.txt');
    const ancestorLink = join(directory, 'ancestor-link');
    const fixture = join(directory, 'hard-link-source.txt');
    const hardLink = join(directory, 'hard-link.txt');
    await fs.symlink(doc!.file_path, leafLink);
    await fs.symlink(directory, ancestorLink, 'dir');
    await fs.writeFile(fixture, 'Benign hard-link fixture.');
    await fs.link(fixture, hardLink);
    vi.mocked(fs.open).mockClear();
    for (const file_path of [
      leafLink,
      join(ancestorLink, basename(doc!.file_path)),
      hardLink,
      directory,
    ]) {
      await expect(readDocumentLocally({ ...doc!, file_path })).rejects.toMatchObject({
        code: 'validation',
      });
    }
    expect(fs.open).not.toHaveBeenCalled();
  });

  it('accepts a home alias but refuses a linked managed root', async () => {
    const [doc] = listDocuments(db, 'read-containment-case');
    const home = join(outside, 'home');
    const alias = join(outside, 'home-alias');
    await fs.mkdir(home);
    await fs.symlink(home, alias, 'dir');
    vi.stubEnv('HOME', alias);
    try {
      const root = documentsDir();
      const file_path = join(root, 'fixture.txt');
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(file_path, 'Fixture under an aliased home.');
      for (const path of [file_path, await fs.realpath(file_path)]) {
        await expect(readDocumentLocally({ ...doc!, file_path: path })).resolves.toMatchObject({
          text: 'Fixture under an aliased home.',
        });
      }
      const parked = join(root, '..', 'parked');
      await fs.rename(root, parked);
      await fs.symlink(parked, root, 'dir');
      await expect(readDocumentLocally({ ...doc!, file_path })).rejects.toMatchObject({
        code: 'validation',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
