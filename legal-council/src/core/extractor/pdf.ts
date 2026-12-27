/**
 * PDF text extraction using pdfjs-dist (Mozilla's PDF.js).
 *
 * Strategy: native text extraction from text-based PDFs. Scanned/image-based PDFs have no text
 * layer: they parse to `no_text`, which the upload refuses (scanned-PDF support is a product
 * decision, see T1.8).
 *
 * pdf.js runs in a separate process with a page cap and a timeout so a slow PDF does not stall
 * the API or CLI.
 */

import type { DocumentParser, DocumentSource, ParseResult } from '../../types/extractor.js';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_EXTRACTION_TIMEOUT_MS,
  packagesDirOf,
  runExtractionWorker,
} from './extraction-worker.js';
import { textResult } from './parse-result.js';
import { PDF_WORKER_SOURCE } from './pdf-worker-source.js';

/** Documents above this page count are refused before any page is read. */
const MAX_PDF_PAGES = 3000;

/** Extraction stops and refuses the document once its text passes this many characters. */
const MAX_PDF_TEXT_CHARS = 20_000_000;

/** The legacy build: the standard one needs JavaScript features Node 22 and 24 do not have. */
function pdfjsPath(): string {
  try {
    return createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.mjs');
  } catch {
    throw new Error('PDF parsing is unavailable: pdfjs-dist is not installed');
  }
}

function extractPdfText(pdfData: Buffer, timeoutMs: number) {
  const path = pdfjsPath();
  return runExtractionWorker({
    source: PDF_WORKER_SOURCE,
    packagesDir: packagesDirOf(path),
    workerData: {
      pdfjsUrl: pathToFileURL(path).href,
      maxPages: MAX_PDF_PAGES,
      maxTextChars: MAX_PDF_TEXT_CHARS,
    },
    data: new Uint8Array(pdfData),
    timeoutMs,
    label: 'PDF',
  });
}

function generateDocumentId(source: DocumentSource): string {
  const hash = createHash('sha256').update(source.filePath).digest('hex').slice(0, 12);
  return `doc-pdf-${hash}`;
}

export class PdfParser implements DocumentParser {
  format = 'pdf' as const;
  private readonly timeoutMs: number;

  constructor(options: { timeoutMs?: number } = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_EXTRACTION_TIMEOUT_MS;
  }

  async parse(source: DocumentSource): Promise<ParseResult> {
    const fs = await import('fs');
    return this.parseBytes(source, await fs.promises.readFile(source.filePath));
  }

  async parseBytes(source: DocumentSource, data: Buffer): Promise<ParseResult> {
    const { text, pageCount } = await extractPdfText(data, this.timeoutMs);
    if (pageCount === undefined || pageCount > MAX_PDF_PAGES) {
      throw new Error('PDF extraction returned an invalid page count');
    }
    return textResult(source, generateDocumentId(source), text, pageCount);
  }
}
