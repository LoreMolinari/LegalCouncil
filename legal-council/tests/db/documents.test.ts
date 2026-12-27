import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import {
  applyMigrations,
  createCase,
  createDocument,
  deleteDocument,
  documentCount,
  getDocumentById,
  hasDocument,
  listDocuments,
  openTestDb,
  resetDb,
  totalSizeBytes,
  updateDocument,
} from '../../src/db/index.js';
import { freshTestDb } from '../helpers/db-fixtures.js';

afterAll(() => {
  resetDb();
});

describe('documents', () => {
  let db: Database.Database;

  beforeEach(() => {
    resetDb();
    db = openTestDb();
    applyMigrations(db);
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
  });

  describe('hasDocument', () => {
    it('is false for an unknown document', () => {
      expect(hasDocument(db, 'doc-missing')).toBe(false);
    });

    it('is true once the document is created and false after it is deleted', () => {
      createDocument(db, {
        id: 'doc-1',
        case_id: 'case-1',
        file_path: '/path/to/contract.pdf',
        side: 'attore',
        classification: 'claim',
        size_bytes: 10,
      });
      expect(hasDocument(db, 'doc-1')).toBe(true);
      deleteDocument(db, 'doc-1');
      expect(hasDocument(db, 'doc-1')).toBe(false);
    });
  });
});

describe('document CRUD', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = freshTestDb();
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
  });

  it('creates a document', () => {
    const d = createDocument(db, {
      id: 'doc-1',
      case_id: 'case-1',
      file_path: '/path/to/contract.pdf',
      side: 'attore',
      classification: 'claim',
      size_bytes: 102400,
    });
    expect(d.file_path).toBe('/path/to/contract.pdf');
    expect(d.size_bytes).toBe(102400);
  });

  it('lists documents for a case', () => {
    createDocument(db, {
      id: 'doc-1',
      case_id: 'case-1',
      file_path: '/path/to/1.pdf',
      side: 'attore',
      classification: 'claim',
      size_bytes: 100000,
    });
    createDocument(db, {
      id: 'doc-2',
      case_id: 'case-1',
      file_path: '/path/to/2.pdf',
      side: 'convenuto',
      classification: 'claim',
      size_bytes: 200000,
    });
    const all = listDocuments(db, 'case-1');
    expect(all).toHaveLength(2);

    const attoreDocs = listDocuments(db, 'case-1', { side: 'attore' });
    expect(attoreDocs).toHaveLength(1);
  });

  it('checks total size', () => {
    createDocument(db, {
      id: 'doc-1',
      case_id: 'case-1',
      file_path: '/a.pdf',
      side: 'attore',
      classification: 'claim',
      size_bytes: 10000000,
    });
    createDocument(db, {
      id: 'doc-2',
      case_id: 'case-1',
      file_path: '/b.pdf',
      side: 'attore',
      classification: 'evidence',
      size_bytes: 20000000,
    });
    expect(totalSizeBytes(db, 'case-1')).toBe(30000000);
    expect(documentCount(db, 'case-1')).toBe(2);
  });

  it('deletes a document', () => {
    createDocument(db, {
      id: 'doc-1',
      case_id: 'case-1',
      file_path: '/path/to/1.pdf',
      side: 'attore',
      classification: 'claim',
      size_bytes: 100000,
    });
    expect(deleteDocument(db, 'doc-1')).toBe(true);
    expect(listDocuments(db, 'case-1')).toHaveLength(0);
  });
});

describe('document updates', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = freshTestDb();
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
    createDocument(db, {
      id: 'doc-1',
      case_id: 'case-1',
      file_path: '/path/a.pdf',
      side: 'attore',
      classification: 'claim',
      size_bytes: 10,
    });
  });

  it('keeps every column that is left undefined', () => {
    const updated = updateDocument(db, 'doc-1', { size_bytes: 20 });
    expect(updated).toMatchObject({ file_path: '/path/a.pdf', side: 'attore', size_bytes: 20 });
  });

  it('refuses null for a NOT NULL column instead of ignoring it', () => {
    expect(() =>
      // @ts-expect-error — the input type excludes null; this pins what the database does with one
      updateDocument(db, 'doc-1', { file_path: null }),
    ).toThrow(/NOT NULL constraint failed: documents.file_path/);
    expect(getDocumentById(db, 'doc-1')?.file_path).toBe('/path/a.pdf');
  });
});
