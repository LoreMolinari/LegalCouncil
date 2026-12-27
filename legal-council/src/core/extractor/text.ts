/**
 * Plain text / Markdown file parser.
 *
 * The simplest parser: decodes the file (see decodeText) and returns it as-is.
 * Markdown elements (headings, lists, code blocks) are preserved verbatim
 * since the AI extraction step handles semantic interpretation.
 */

import type { DocumentParser, DocumentSource, ParseResult } from '../../types/extractor.js';
import { createHash } from 'crypto';
import { textResult } from './parse-result.js';

function generateDocumentId(source: DocumentSource): string {
  const hash = createHash('sha256').update(source.filePath).digest('hex').slice(0, 12);
  return `doc-txt-${hash}`;
}

/** True when the bytes start with a UTF-16 byte order mark (LE FF FE, BE FE FF). */
export function hasUtf16Bom(data: Uint8Array): boolean {
  return (data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff);
}

/**
 * Decode a text file: UTF-16 when it starts with a byte order mark, UTF-8 when the bytes are valid
 * UTF-8, otherwise Windows-1252, the usual encoding of Italian text files that are not UTF-8.
 * A byte order mark is dropped.
 */
function decodeText(data: Uint8Array): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return new TextDecoder('windows-1252').decode(data);
  }
}

/** Count lines as a proxy for pages. */
function pageCountOf(text: string): number {
  return Math.max(1, Math.ceil(text.split('\n').length / 50));
}

export class TextParser implements DocumentParser {
  format = 'text' as const;

  async parse(source: DocumentSource): Promise<ParseResult> {
    const fs = await import('fs');
    return this.parseBytes(source, fs.readFileSync(source.filePath));
  }

  async parseBytes(source: DocumentSource, data: Buffer): Promise<ParseResult> {
    const text = decodeText(data).trim();
    return textResult(source, generateDocumentId(source), text, pageCountOf(text));
  }

  /**
   * Alias for parse() — used by some test fixtures. Accepts inline text or a buffer as well.
   */
  async extract(source: DocumentSource | string | Buffer): Promise<ParseResult> {
    let text: string;
    let filePath: string;

    if (typeof source === 'string') {
      // Treat string as raw text content
      text = source;
      filePath = `inline-${createHash('sha256').update(source).digest('hex').slice(0, 8)}`;
    } else if (Buffer.isBuffer(source)) {
      text = decodeText(source);
      filePath = `inline-buffer-${createHash('sha256').update(source).digest('hex').slice(0, 8)}`;
    } else {
      // DocumentSource
      const fs = await import('fs');
      text = decodeText(fs.readFileSync(source.filePath)).trim();
      filePath = source.filePath;
    }

    const inline: DocumentSource = {
      filePath,
      format: 'text',
      sizeBytes: text.length,
      side: 'sistema',
      classification: 'other',
      label: 'inline',
    };
    return textResult(inline, generateDocumentId(inline), text, pageCountOf(text));
  }
}
