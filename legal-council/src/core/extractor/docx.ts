/**
 * DOCX text extraction.
 *
 * Strategy: in a separate process, read the main document part out of the ZIP archive (DOCX is a
 * ZIP): the part `_rels/.rels` names, or `word/document.xml` when there is none. Then walk its
 * body in document order: text elements, tabs and breaks, one paragraph per `<w:p>` (see
 * docx-worker-source.ts and docx-zip-worker-source.ts).
 *
 * Dependencies: node:fs; in the worker, fflate (streaming inflate) and xml2js (XML parser).
 */

import type { DocumentParser, DocumentSource, ParseResult } from '../../types/extractor.js';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { DOCX_WORKER_SOURCE } from './docx-worker-source.js';
import {
  DEFAULT_EXTRACTION_TIMEOUT_MS,
  packagesDirOf,
  runExtractionWorker,
} from './extraction-worker.js';
import { textResult } from './parse-result.js';

/** Upper bound on the uncompressed size of word/document.xml, declared or real (zip-bomb guard). */
const MAX_DOCUMENT_XML_BYTES = 20 * 1024 * 1024;

/** A DOCX has tens to hundreds of entries; a directory far past that only costs time to walk. */
const MAX_ARCHIVE_ENTRIES = 10_000;

function generateDocumentId(source: DocumentSource): string {
  const hash = createHash('sha256').update(source.filePath).digest('hex').slice(0, 12);
  return `doc-docx-${hash}`;
}

function modulePath(name: string): string {
  return createRequire(import.meta.url).resolve(name);
}

/**
 * Extract text from a DOCX file's bytes. DOCX is a ZIP archive whose main document part is named
 * in _rels/.rels (usually word/document.xml). A corrupt archive or a missing word/document.xml
 * reads as no text; a main part that _rels/.rels names but the archive lacks is refused.
 */
function extractDocxText(fileData: Buffer, timeoutMs: number) {
  const xml2jsPath = modulePath('xml2js');
  return runExtractionWorker({
    source: DOCX_WORKER_SOURCE,
    packagesDir: packagesDirOf(xml2jsPath),
    workerData: {
      xml2jsPath,
      fflatePath: modulePath('fflate'),
      limits: { maxEntries: MAX_ARCHIVE_ENTRIES, maxXmlBytes: MAX_DOCUMENT_XML_BYTES },
    },
    data: new Uint8Array(fileData),
    timeoutMs,
    label: 'DOCX',
  });
}

export class DocxParser implements DocumentParser {
  format = 'docx' as const;
  private readonly timeoutMs: number;

  constructor(options: { timeoutMs?: number } = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_EXTRACTION_TIMEOUT_MS;
  }

  async parse(source: DocumentSource): Promise<ParseResult> {
    const fs = await import('fs');
    return this.parseBytes(source, fs.readFileSync(source.filePath));
  }

  async parseBytes(source: DocumentSource, data: Buffer): Promise<ParseResult> {
    const { text, possiblyInvisible } = await extractDocxText(data, this.timeoutMs);
    // DOCX is treated as a single page unit
    const result = textResult(source, generateDocumentId(source), text, 1);
    return result.kind === 'text' && possiblyInvisible ? { ...result, possiblyInvisible } : result;
  }
}
