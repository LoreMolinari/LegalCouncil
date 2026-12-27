import { describe, it, expect } from 'vitest';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deflateRawSync } from 'node:zlib';
import { DocxParser } from '../../../src/core/extractor/docx.js';
import type { ParseResult } from '../../../src/types/extractor.js';

/** The text of a parse result; a `no_text` result fails the test. */
function textOf(result: ParseResult): string {
  if (result.kind !== 'text') throw new Error(`expected text, got ${result.kind}`);
  return result.text;
}

// Fixture: one paragraph split over three runs, one text element with xml:space="preserve",
// and a second paragraph. Built as a plain ZIP with word/document.xml.
const FIXTURE = resolve(__dirname, '../../fixtures/multirun.docx');

/**
 * A ZIP laid out like a streaming writer makes it: general-purpose bit 3 set, sizes zero in the
 * local headers, real sizes in a data descriptor after each entry and in the central directory.
 */
function streamingZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const compressed = deflateRawSync(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0008, 6); // bit 3: sizes follow the data
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(name.length, 26);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(compressed.length, 8);
    descriptor.writeUInt32LE(entry.data.length, 12);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0008, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt32LE(compressed.length, 20);
    header.writeUInt32LE(entry.data.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    parts.push(local, name, compressed, descriptor);
    offset += local.length + name.length + compressed.length + descriptor.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

describe('DOCX text extraction', () => {
  it('joins the runs of a paragraph and reads text elements that carry attributes', async () => {
    const parser = new DocxParser();
    const extracted = await parser.parse({
      filePath: FIXTURE,
      format: 'docx',
      sizeBytes: 1,
      side: 'attore',
      classification: 'claim',
    });
    expect(textOf(extracted)).toBe('Il contratto del 15/01/2024 non pagato.\n\nArt. 1453 c.c.');
    expect(textOf(extracted)).not.toContain('[object Object]');
  });

  it('reads archives whose local headers leave the sizes to a data descriptor', async () => {
    const xml =
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:p><w:r><w:t>Primo paragrafo.</w:t></w:r></w:p><w:p><w:r><w:t>Secondo.</w:t></w:r></w:p></w:body></w:document>';
    const directory = mkdtempSync(join(tmpdir(), 'lc-docx-'));
    try {
      const filePath = join(directory, 'streamed.docx');
      writeFileSync(
        filePath,
        streamingZip([
          { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
          { name: 'word/document.xml', data: Buffer.from(xml) },
        ]),
      );
      const extracted = await new DocxParser().parse({
        filePath,
        format: 'docx',
        sizeBytes: 1,
        side: 'attore',
        classification: 'claim',
      });
      expect(textOf(extracted)).toBe('Primo paragrafo.\n\nSecondo.');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
