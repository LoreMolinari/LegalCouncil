// The upload check on text files: is there any text, without decoding the whole file for it.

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

const LE = [0xff, 0xfe];
const BE = [0xfe, 0xff];
const BLANK_MB = Buffer.alloc(1024 * 1024, ' \n');

const FILES: Array<[string, Buffer, boolean]> = [
  ['an empty file', Buffer.alloc(0), false],
  ['UTF-8 text', Buffer.from('Perché'), true],
  ['a UTF-8 mark alone', Buffer.from([0xef, 0xbb, 0xbf]), false],
  ['Unicode spaces in UTF-8', Buffer.from('\u00a0\u2003\u3000\n'), false],
  ['Windows-1252 text', Buffer.from('\u00e8', 'latin1'), true],
  ['a Windows-1252 no-break space', Buffer.from([0x20, 0xa0, 0x0a]), false],
  ['UTF-8 spaces in a file that is not UTF-8', Buffer.from([0xe3, 0x80, 0x80, 0xa0]), true],
  ['a character cut at the end', Buffer.from([0x20, 0xc3]), true],
  ['UTF-16 LE text', Buffer.from([...LE, 0x41, 0x00]), true],
  ['UTF-16 LE blanks', Buffer.from([...LE, 0x20, 0x00, 0x0a, 0x00]), false],
  ['UTF-16 BE text', Buffer.from([...BE, 0x00, 0x41]), true],
  ['UTF-16 BE blanks', Buffer.from([...BE, 0x00, 0x20]), false],
  ['a UTF-16 mark and half a character', Buffer.from([...LE, 0x20]), true],
  ['text after a megabyte of blanks', Buffer.concat([BLANK_MB, Buffer.from('fine')]), true],
  ['1252 text after a megabyte of blanks', Buffer.concat([BLANK_MB, Buffer.from([0xe8])]), true],
  ['a megabyte of blanks', BLANK_MB, false],
];

describe('TextParser.hasText', () => {
  it.each(FILES)('agrees with the full parse on %s', async (_name, data, expected) => {
    const parser = new TextParser();
    expect((await parser.parseBytes(SOURCE, data)).kind).toBe(expected ? 'text' : 'no_text');
    expect(await parser.hasText(data)).toBe(expected);
  });

  it('lets other work run while it reads a large blank file', async () => {
    let turns = 0;
    let done = false;
    const tick = () => {
      turns++;
      if (!done) setImmediate(tick);
    };
    setImmediate(tick);
    await new TextParser().hasText(Buffer.alloc(8 * 1024 * 1024, ' '));
    done = true;
    expect(turns).toBeGreaterThan(8);
  });
});

describe('TextParser page count', () => {
  it.each([
    ['one line', 'a', 1],
    ['50 lines', 'a\n'.repeat(49) + 'a', 1],
    ['51 lines', 'a\n'.repeat(50) + 'a', 2],
  ])('counts 50 lines to a page: %s', async (_name, text, pages) => {
    const result = await new TextParser().parseBytes(SOURCE, Buffer.from(text));
    expect(result.kind === 'text' && result.pageCount).toBe(pages);
  });
});
