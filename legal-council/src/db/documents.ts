/**
 * CRUD operations for the `documents` table.
 */

import Database from 'better-sqlite3';
import { Document, DocumentInsert, DocumentClassification, DocumentSide } from './types.js';
import { generateUuid, isoTimestamp, nowIso, updateRow } from './utils.js';

/**
 * Create a new document record.
 * Files stay local — only the path is stored.
 */
export function createDocument(db: Database.Database, input: DocumentInsert): Document {
  const id = input.id ?? generateUuid();
  db.prepare(
    `INSERT INTO documents (id, case_id, file_path, side, classification, size_bytes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.case_id,
    input.file_path,
    input.side,
    input.classification,
    input.size_bytes,
    nowIso(),
  );

  return getDocumentById(db, id)!;
}

/** Every column of a document row, in the order `toDocument` reads them. */
const DOCUMENT_COLUMNS = 'id, case_id, file_path, side, classification, size_bytes, created_at';

/** A `documents` row as SQLite returns it. */
interface DocumentRow {
  id: string;
  case_id: string;
  file_path: string;
  side: DocumentSide;
  classification: DocumentClassification;
  size_bytes: number;
  created_at: string;
}

/** The one mapper from a stored document row to a Document. */
function toDocument(row: DocumentRow): Document {
  return {
    id: row.id,
    case_id: row.case_id,
    file_path: row.file_path,
    side: row.side,
    classification: row.classification,
    size_bytes: row.size_bytes,
    created_at: isoTimestamp(row.created_at),
  };
}

/**
 * Get a document by ID.
 */
export function getDocumentById(db: Database.Database, id: string): Document | undefined {
  const row = db.prepare(`SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE id = ?`).get(id) as
    DocumentRow | undefined;
  return row ? toDocument(row) : undefined;
}

/**
 * List documents for a case, optionally filtered by side or classification.
 */
export function listDocuments(
  db: Database.Database,
  caseId: string,
  options: { side?: DocumentSide; classification?: DocumentClassification } = {},
): Document[] {
  let sql = `SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE case_id = ?`;
  const params: (string | number)[] = [caseId];

  if (options.side) {
    sql += ' AND side = ?';
    params.push(options.side);
  }
  if (options.classification) {
    sql += ' AND classification = ?';
    params.push(options.classification);
  }

  sql += ' ORDER BY julianday(created_at) DESC';

  return (db.prepare(sql).all(...params) as DocumentRow[]).map(toDocument);
}

/**
 * Update a document record (partial update).
 */
export function updateDocument(
  db: Database.Database,
  id: string,
  input: Partial<Pick<Document, 'file_path' | 'side' | 'classification' | 'size_bytes'>>,
): Document | undefined {
  if (!getDocumentById(db, id)) return undefined;
  // Every column is NOT NULL: undefined keeps the value, and a null is refused by the database
  // (it used to be ignored silently, which looked like a successful update).
  updateRow(
    db,
    'documents',
    { column: 'id', value: id },
    {
      file_path: input.file_path,
      side: input.side,
      classification: input.classification,
      size_bytes: input.size_bytes,
    },
  );
  return getDocumentById(db, id);
}

/**
 * Delete a document record.
 */
export function deleteDocument(db: Database.Database, id: string): boolean {
  const existing = getDocumentById(db, id);
  if (!existing) return false;

  db.prepare('DELETE FROM documents WHERE id = ?').run(id);
  return true;
}

/**
 * Get total file size for a case (for the 50 MB limit check).
 */
export function totalSizeBytes(db: Database.Database, caseId: string): number {
  const result = db
    .prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM documents WHERE case_id = ?')
    .get(caseId) as { total: number };
  return result.total;
}

/**
 * Get document count for a case (for the 10-file limit check).
 */
export function documentCount(db: Database.Database, caseId: string): number {
  const result = db
    .prepare('SELECT COUNT(*) AS count FROM documents WHERE case_id = ?')
    .get(caseId) as { count: number };
  return result.count;
}

/**
 * Check if a document exists.
 */
export function hasDocument(db: Database.Database, documentId: string): boolean {
  const result = db
    .prepare('SELECT COUNT(*) AS count FROM documents WHERE id = ?')
    .get(documentId) as { count: number };
  return result.count > 0;
}

/** Store a new side and classification for one document (validation is the caller's job). */
export function setDocumentSideAndClassification(
  db: Database.Database,
  documentId: string,
  side: string,
  classification: string,
): void {
  db.prepare('UPDATE documents SET side = ?, classification = ? WHERE id = ?').run(
    side,
    classification,
    documentId,
  );
}
