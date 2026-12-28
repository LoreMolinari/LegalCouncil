/**
 * Document uploads and reads: the bytes are checked (type, size, content, quota) and parsed before
 * anything is stored; the file is copied into the managed directory with mode 0600; a stored
 * document is read back with the local parsers. The async path never blocks the event loop.
 */

import type Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { createDocument, documentCount, totalSizeBytes } from '../db/documents.js';
import { generateUuid } from '../db/utils.js';
import type { Document } from '../db/types.js';
import type { DocumentClassification, DocumentSide } from '../types/domain.js';
import { DocxParser, NO_TEXT_MESSAGE, PdfParser, TextParser } from '../core/extractor/index.js';
import { redactSecrets } from '../core/redact.js';
import { hasUtf16Bom } from '../core/extractor/text.js';
import type { DocumentFormat, DocumentSource, ExtractedText } from '../types/extractor.js';
import { ServiceError } from './errors.js';
import { getCaseOrThrow } from './cases.js';
import {
  canonicalManagedPath,
  canonicalManagedPathSync,
  createManagedDirectory,
  createManagedDirectorySync,
  managedRoot,
  readManagedFile,
} from './managed-files.js';
import {
  ALLOWED_EXTENSIONS,
  assertNotFinalized,
  displayName,
  documentSource,
  toDocumentView,
  validateDocumentMeta,
  type DocumentView,
  type UploadedDocumentView,
} from './documents.js';

const MAX_DOCUMENTS_PER_CASE = 10;

const MAX_FILENAME = 120;

export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

const MAX_CASE_BYTES = 50 * 1024 * 1024;

const PARSERS = { pdf: new PdfParser(), docx: new DocxParser(), text: new TextParser() };

interface UploadInput {
  filename: string;
  data: Buffer;
  side: string;
  classification: string;
}

/** The upload checks that read no file content, in the order the API reports them. */
function validateUpload(
  db: Database.Database,
  caseId: string,
  input: UploadInput,
): { format: DocumentFormat; safeName: string } {
  const case_ = getCaseOrThrow(db, caseId);
  assertNotFinalized(db, caseId);
  validateDocumentMeta(input.side, input.classification, case_.procedure_type);
  const safeName = safeFilename(input.filename);
  const format = ALLOWED_EXTENSIONS[extname(safeName).toLowerCase()];
  if (!format) {
    throw new ServiceError(
      'validation',
      `Unsupported file type. Allowed: ${Object.keys(ALLOWED_EXTENSIONS).join(', ')}`,
    );
  }
  if (input.data.length === 0) {
    throw new ServiceError('validation', 'The uploaded file is empty');
  }
  if (input.data.length > MAX_DOCUMENT_BYTES) {
    throw new ServiceError('too_large', 'File too large (max 50 MB)');
  }
  if (!matchesFormat(format, input.data)) {
    throw new ServiceError(
      'validation',
      `The file content does not match its ${format.toUpperCase()} extension`,
    );
  }
  if (documentCount(db, caseId) >= MAX_DOCUMENTS_PER_CASE) {
    throw new ServiceError(
      'conflict',
      `Case already has ${MAX_DOCUMENTS_PER_CASE} documents (maximum)`,
    );
  }
  if (totalSizeBytes(db, caseId) + input.data.length > MAX_CASE_BYTES) {
    throw new ServiceError('too_large', 'Total case size would exceed 50 MB');
  }
  return { format, safeName };
}

/** Store an upload. Use uploadDocumentWithText to refuse documents with no extractable text. */
export function uploadDocument(
  db: Database.Database,
  caseId: string,
  input: UploadInput,
): DocumentView {
  const { safeName } = validateUpload(db, caseId, input);
  const { id, target } = documentTarget(caseId, safeName);
  const file = canonicalManagedPathSync(target);
  createManagedDirectorySync(dirname(file));
  fs.writeFileSync(file, input.data, { mode: 0o600, flag: 'wx' });
  try {
    return commitUpload(db, caseId, id, target, input);
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  }
}

/**
 * Where an upload is stored: a fresh id and its path under the managed root, as the database
 * records it. Writers use its canonical form, in a folder that is checked to have no link, and
 * create the file exclusively so an existing file or link is never written through.
 */
function documentTarget(caseId: string, safeName: string) {
  const id = `doc-${generateUuid()}`;
  return { id, target: resolve(managedRoot(), caseId, `${id}-${safeName}`) };
}

function recordUpload(
  db: Database.Database,
  caseId: string,
  id: string,
  target: string,
  input: UploadInput,
): DocumentView {
  const doc = createDocument(db, {
    id,
    case_id: caseId,
    file_path: target,
    side: input.side as DocumentSide,
    classification: input.classification as DocumentClassification,
    size_bytes: input.data.length,
  });
  return toDocumentView(doc);
}

/**
 * Upload a document unless the local parser finds no text in it (a scanned PDF, a blank file).
 * The bytes are parsed before anything is stored, so a refused document leaves no trace.
 */
export async function uploadDocumentWithText(
  db: Database.Database,
  caseId: string,
  input: UploadInput,
): Promise<UploadedDocumentView> {
  const { format, safeName } = validateUpload(db, caseId, input);
  const source: DocumentSource = {
    filePath: safeName,
    format,
    sizeBytes: input.data.length,
    side: input.side as DocumentSide,
    classification: input.classification as DocumentClassification,
  };
  const warnings = await checkText(source, input.data);
  // The async path writes without blocking the event loop, with the same mode-0600 discipline.
  const { id, target } = documentTarget(caseId, safeName);
  const file = await canonicalManagedPath(target);
  await createManagedDirectory(dirname(file));
  await fsp.writeFile(file, input.data, { mode: 0o600, flag: 'wx' });
  try {
    return { ...commitUpload(db, caseId, id, target, input), warnings };
  } catch (err) {
    await fsp.rm(file, { force: true }).catch(() => {});
    throw err;
  }
}

/** Recheck mutable case limits inside the same transaction that records the uploaded file. */
function commitUpload(
  db: Database.Database,
  caseId: string,
  id: string,
  target: string,
  input: UploadInput,
): DocumentView {
  return db
    .transaction(() => {
      validateUpload(db, caseId, input);
      return recordUpload(db, caseId, id, target, input);
    })
    .immediate();
}

function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .replace(/[^A-Za-z0-9._ -]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned) throw new ServiceError('validation', 'Invalid filename');
  if (cleaned.length <= MAX_FILENAME) return cleaned;
  // Shorten the base, not the extension: the extension decides the accepted format.
  const extension = extname(cleaned).slice(0, 10);
  return `${cleaned.slice(0, MAX_FILENAME - extension.length)}${extension}`;
}

function matchesFormat(format: DocumentFormat, data: Buffer): boolean {
  if (format === 'pdf') return data.subarray(0, 5).toString('latin1') === '%PDF-';
  if (format === 'docx') return data.subarray(0, 2).toString('latin1') === 'PK';
  // Text holds no NUL byte. UTF-16 is full of them, so its byte order mark is accepted instead,
  // unless two NUL bytes follow: that is a UTF-32 file, which the decoder would misread.
  if (hasUtf16Bom(data)) return !(data.length >= 4 && data[2] === 0 && data[3] === 0);
  return !data.includes(0);
}

/** A document the parser cannot read. A parser message can quote the file, so it is redacted. */
function unreadable(err: unknown): never {
  const reason = err instanceof Error ? redactSecrets(err.message) : 'unknown error';
  throw new ServiceError('validation', `The document could not be read: ${reason}`);
}

/** Refuse a document with no text. A text file is only read up to its first text. */
async function checkText(
  source: DocumentSource,
  data: Buffer,
): Promise<UploadedDocumentView['warnings']> {
  if (source.format !== 'text') {
    const { possiblyInvisible } = await extractText(source, data);
    return possiblyInvisible ? ['possibly_invisible_text'] : [];
  }
  if (await PARSERS.text.hasText(data).catch(unreadable)) return [];
  throw new ServiceError('validation', NO_TEXT_MESSAGE);
}

/** Parse a document that must have text. */
async function extractText(source: DocumentSource, data: Buffer): Promise<ExtractedText> {
  const parsed = await PARSERS[source.format].parseBytes(source, data).catch(unreadable);
  if (parsed.kind === 'no_text') throw new ServiceError('validation', NO_TEXT_MESSAGE);
  return parsed;
}

/** Read and parse a managed document without contacting a provider. */
export async function readDocumentLocally(doc: Document): Promise<ExtractedText> {
  const data = await readManagedFile(doc.file_path, MAX_DOCUMENT_BYTES).catch((err: unknown) => {
    if (err instanceof ServiceError) throw err;
    // A file removed or made unreadable outside the app will not come back by retrying.
    throw new ServiceError(
      'precondition',
      `The file of document "${displayName(doc.id, doc.file_path)}" can no longer be read. Delete the document and upload it again.`,
      { cause: err },
    );
  });
  // A stored document with no text (uploaded before the check) must not draft an empty section.
  return extractText(documentSource(doc), data);
}
