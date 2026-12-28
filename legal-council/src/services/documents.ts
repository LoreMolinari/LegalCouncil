/**
 * Documents: the metadata of uploaded files (side, classification), listing and editing them, and
 * deleting them with their managed copy. Uploads and reads are in document-uploads.ts. Nothing here
 * is allowed once the dossier is final.
 */

import type Database from 'better-sqlite3';
import * as fsp from 'node:fs/promises';
import { extname, sep } from 'node:path';
import {
  deleteDocument,
  getDocumentById,
  listDocuments,
  setDocumentSideAndClassification,
} from '../db/documents.js';
import { getDossierByCaseId } from '../db/dossier.js';
import type { Document } from '../db/types.js';
import {
  DOCUMENT_CLASSIFICATIONS,
  DOCUMENT_SIDES,
  type DocumentClassification,
  type DocumentSide,
  type ProcedureType,
} from '../types/domain.js';
import { SIDES_BY_PROCEDURE } from '../core/extractor/classification.js';
import type { DocumentFormat, DocumentSource } from '../types/extractor.js';
import { ServiceError } from './errors.js';
import { getCaseOrThrow } from './cases.js';
import { removableManagedPath } from './managed-files.js';

/**
 * Validate a document's side and classification against the shared vocabulary and, when the
 * case's procedure type is given, the sides that procedure accepts.
 */
export function validateDocumentMeta(
  side: string,
  classification: string,
  procedureType?: ProcedureType,
): void {
  if (!DOCUMENT_SIDES.includes(side as DocumentSide)) {
    throw new ServiceError(
      'validation',
      `Invalid side "${side}". Valid: ${DOCUMENT_SIDES.join(', ')}`,
    );
  }
  if (procedureType && !SIDES_BY_PROCEDURE[procedureType].includes(side)) {
    throw new ServiceError(
      'validation',
      `Side "${side}" is not valid for a ${procedureType} case. Valid: ${SIDES_BY_PROCEDURE[procedureType].join(', ')}`,
    );
  }
  if (!DOCUMENT_CLASSIFICATIONS.includes(classification as DocumentClassification)) {
    throw new ServiceError(
      'validation',
      `Invalid classification "${classification}". Valid: ${DOCUMENT_CLASSIFICATIONS.join(', ')}`,
    );
  }
}

export const ALLOWED_EXTENSIONS: Record<string, DocumentFormat> = {
  '.pdf': 'pdf',
  '.docx': 'docx',
  '.txt': 'text',
  '.md': 'text',
};

interface DocumentEdit {
  side?: string;
  classification?: string;
}

/** Change the side or classification of an uploaded document. Refused once the dossier is final. */
export function updateDocumentRecord(
  db: Database.Database,
  caseId: string,
  documentId: string,
  edit: DocumentEdit,
): DocumentView {
  return db
    .transaction(() => {
      const case_ = getCaseOrThrow(db, caseId);
      assertNotFinalized(db, caseId);
      const doc = getDocumentById(db, documentId);
      if (!doc || doc.case_id !== caseId)
        throw new ServiceError('not_found', `Document not found: ${documentId}`);
      const side = edit.side ?? doc.side;
      const classification = edit.classification ?? doc.classification;
      validateDocumentMeta(side, classification, case_.procedure_type);
      setDocumentSideAndClassification(db, documentId, side, classification);
      return toDocumentView({
        ...doc,
        side: side as DocumentSide,
        classification: classification as DocumentClassification,
      });
    })
    .immediate();
}

/** Public view of a document: no filesystem paths. */
export interface DocumentView {
  id: string;
  case_id: string;
  filename: string;
  side: DocumentSide;
  classification: DocumentClassification;
  size_bytes: number;
  created_at: string;
}

/** What an upload tells the user about a document it stored. */
type UploadWarning = 'possibly_invisible_text';

/** The view an upload returns. Warnings are not stored, so later reads do not have them. */
export interface UploadedDocumentView extends DocumentView {
  warnings: UploadWarning[];
}

export function toDocumentView(doc: Document): DocumentView {
  return {
    id: doc.id,
    case_id: doc.case_id,
    filename: displayName(doc.id, doc.file_path),
    side: doc.side,
    classification: doc.classification,
    size_bytes: doc.size_bytes,
    created_at: doc.created_at,
  };
}

export function listDocumentViews(db: Database.Database, caseId: string): DocumentView[] {
  getCaseOrThrow(db, caseId);
  return listDocuments(db, caseId).map(toDocumentView);
}

/** Throw conflict if the case's dossier is already finalized. */
export function assertNotFinalized(db: Database.Database, caseId: string): void {
  if (getDossierByCaseId(db, caseId)?.finalized) {
    throw new ServiceError(
      'conflict',
      'The dossier is finalized. Reopen it before changing its documents.',
    );
  }
}

/** The document a delete may remove, or the error that refuses it. */
function deletableDocument(db: Database.Database, caseId: string, documentId: string): Document {
  getCaseOrThrow(db, caseId);
  assertNotFinalized(db, caseId);
  const doc = getDocumentById(db, documentId);
  if (!doc || doc.case_id !== caseId)
    throw new ServiceError('not_found', `Document not found: ${documentId}`);
  return doc;
}

/** Delete a document. Its managed path is checked before the row goes, then the file is removed. */
export async function deleteDocumentRecord(
  db: Database.Database,
  caseId: string,
  documentId: string,
): Promise<void> {
  const filePath = deletableDocument(db, caseId, documentId).file_path;
  const target = await removableManagedPath(filePath);
  db.transaction(() => {
    if (deletableDocument(db, caseId, documentId).file_path !== filePath)
      throw new ServiceError('conflict', 'The document changed while deleting it. Try again.');
    deleteDocument(db, documentId);
  }).immediate();
  if (target) await fsp.rm(target, { force: true });
}

export function displayName(id: string, filePath: string): string {
  const base = filePath.split(sep).pop() ?? '';
  return base.startsWith(`${id}-`) ? base.slice(id.length + 1) : base;
}

/** The format a stored file is parsed as, from its extension. */
function documentFormat(filePath: string): DocumentFormat {
  return ALLOWED_EXTENSIONS[extname(filePath).toLowerCase()] ?? 'text';
}

/** The parser's view of a stored document. One mapping, used by drafting and reads. */
export function documentSource(doc: Document): DocumentSource {
  return {
    filePath: doc.file_path,
    format: documentFormat(doc.file_path),
    sizeBytes: doc.size_bytes,
    side: doc.side,
    classification: doc.classification,
  };
}
