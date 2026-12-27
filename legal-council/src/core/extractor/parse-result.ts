/**
 * Shared pieces of the parsers' typed result (see ParseResult in types/extractor.ts).
 */

import type { DocumentSource, ParseResult } from '../../types/extractor.js';

/** Refusal shown when a document yields no text. Scanned PDFs are not supported. */
export const NO_TEXT_MESSAGE =
  'The document has no extractable text: scanned PDFs are not supported. Upload a text-based PDF, DOCX or text file.';

/** A text result, or `no_text` when the text is blank. */
export function textResult(
  source: DocumentSource,
  documentId: string,
  text: string,
  pageCount: number,
): ParseResult {
  if (text.trim() === '') return { kind: 'no_text' };
  return {
    kind: 'text',
    documentId,
    side: source.side,
    classification: source.classification,
    label: source.label,
    text,
    pageCount,
    detectedLanguage: 'it',
    isAiGenerated: false,
  };
}
