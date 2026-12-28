/**
 * Plain text / Markdown file parser.
 *
 * The simplest parser: decodes the file (see decodeText) and returns it as-is.
 * Markdown elements (headings, lists, code blocks) are preserved verbatim
 * since the AI extraction step handles semantic interpretation.
 */

import type { DocumentParser, DocumentSource, ParseResult } from '../../types/extractor.js';
import { createHash } from 'crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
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

/** How much of a file the text check decodes before it lets other work run. */
const CHECK_SLICE_BYTES = 256 * 1024;

/**
 * True when the bytes decode to anything but white space. Stops at the first slice with text.
 * Throws when `fatal` and the bytes read so far are not valid in that encoding.
 */
async function decodesToText(data: Uint8Array, encoding: string, fatal = false): Promise<boolean> {
  const decoder = new TextDecoder(encoding, { fatal });
  for (let at = 0; at < data.length; at += CHECK_SLICE_BYTES) {
    if (at > 0) await nextTurn();
    const slice = data.subarray(at, at + CHECK_SLICE_BYTES);
    if (decoder.decode(slice, { stream: true }).trim() !== '') return true;
  }
  return decoder.decode().trim() !== '';
}

/** Count lines as a proxy for pages. Splitting a large text would build a string for every line. */
function pageCountOf(text: string): number {
  let lines = 1;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) lines++;
  return Math.ceil(lines / 50);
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
   * Whether parseBytes() would find text, for an upload that does not need the text itself.
   * Text found in valid UTF-8 stays text if a later byte makes the file Windows-1252, because
   * no byte that starts a visible UTF-8 character is white space there.
   */
  async hasText(data: Buffer): Promise<boolean> {
    if (hasUtf16Bom(data)) return decodesToText(data, data[0] === 0xff ? 'utf-16le' : 'utf-16be');
    try {
      return await decodesToText(data, 'utf-8', true);
    } catch {
      return decodesToText(data, 'windows-1252');
    }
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
