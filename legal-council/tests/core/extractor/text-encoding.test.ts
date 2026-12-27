import { describe, expect, it } from 'vitest';
import { TextParser } from '../../../src/core/extractor/text.js';
import type { DocumentSource } from '../../../src/types/extractor.js';

const SOURCE: DocumentSource = {
  filePath: 'atto.txt',
  format: 'text',
  sizeBytes: 1,
  side: 'attore',
  classification: 'claim',
};

async function textOf(data: Buffer): Promise<string> {
  const result = await new TextParser().parseBytes(SOURCE, data);
  if (result.kind !== 'text') throw new Error(`expected text, got ${result.kind}`);
  return result.text;
}

const ITALIAN = 'Perché la società è inadempiente: 1.000 €.';

function utf16be(text: string): Buffer {
  const le = Buffer.from(text, 'utf16le');
  const be = Buffer.alloc(le.length);
  for (let i = 0; i < le.length; i += 2) {
    be[i] = le[i + 1]!;
    be[i + 1] = le[i]!;
  }
  return be;
}

describe('text file encodings', () => {
  it('reads UTF-8', async () => {
    expect(await textOf(Buffer.from(ITALIAN, 'utf8'))).toBe(ITALIAN);
  });

  it('strips a UTF-8 byte order mark', async () => {
    const data = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(ITALIAN, 'utf8')]);
    expect(await textOf(data)).toBe(ITALIAN);
  });

  it('reads Windows-1252 (Latin-1) text instead of replacing accents with U+FFFD', async () => {
    // "Perché ... è ... €" in Windows-1252: é = E9, è = E8, € = 80.
    const data = Buffer.from(ITALIAN.replace('€', '\u0080'), 'latin1');
    const text = await textOf(data);
    expect(text).toBe(ITALIAN);
    expect(text).not.toContain('\uFFFD');
  });

  it('reads UTF-16 LE and BE with a byte order mark', async () => {
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(ITALIAN, 'utf16le')]);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be(ITALIAN)]);
    expect(await textOf(le)).toBe(ITALIAN);
    expect(await textOf(be)).toBe(ITALIAN);
  });
});
