// Which part of a DOCX archive is read as the document: the one the package relationships name.

import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { DocxParser } from '../../../src/core/extractor/docx.js';
import type { DocumentSource } from '../../../src/types/extractor.js';

const SOURCE: DocumentSource = {
  filePath: 'package.docx',
  format: 'docx',
  sizeBytes: 1,
  side: 'attore',
  classification: 'claim',
};

const MAIN_DOCUMENT =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
const CORE_PROPERTIES =
  'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties';

function documentXml(text: string): string {
  return (
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    `<w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`
  );
}

/** Package relationships: one main-document relationship per target, plus core properties. */
function rels(...targets: string[]): string {
  const relationships = targets.map(
    (target, index) =>
      `<Relationship Id="rId${index + 1}" Type="${MAIN_DOCUMENT}" Target="${target}"/>`,
  );
  relationships.push(
    `<Relationship Id="rId9" Type="${CORE_PROPERTIES}" Target="docProps/core.xml"/>`,
  );
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `${relationships.join('')}</Relationships>`
  );
}

function parse(files: Record<string, string>) {
  const input: Record<string, Uint8Array> = {};
  for (const [name, text] of Object.entries(files)) input[name] = Buffer.from(text);
  return new DocxParser().parseBytes(SOURCE, Buffer.from(zipSync(input)));
}

async function textOf(files: Record<string, string>): Promise<string> {
  const result = await parse(files);
  if (result.kind !== 'text') throw new Error(`expected text, got ${result.kind}`);
  return result.text;
}

describe('DOCX main document part', () => {
  it('reads the part _rels/.rels names, not a decoy word/document.xml', async () => {
    const text = await textOf({
      '_rels/.rels': rels('word/real.xml'),
      'word/document.xml': documentXml('Esca'),
      'word/real.xml': documentXml('Contratto'),
    });
    expect(text).toBe('Contratto');
  });

  it('finds _rels/.rels whatever the case of its name', async () => {
    const text = await textOf({
      '_Rels/.RELS': rels('word/real.xml'),
      'word/document.xml': documentXml('Esca'),
      'word/real.xml': documentXml('Contratto'),
    });
    expect(text).toBe('Contratto');
  });

  it('refuses the file when it has two relationship parts that differ only in case', async () => {
    await expect(
      parse({
        '_rels/.rels': rels('word/document.xml'),
        '_Rels/.rels': rels('word/real.xml'),
        'word/document.xml': documentXml('Uno'),
        'word/real.xml': documentXml('Due'),
      }),
    ).rejects.toThrow(/more than one _rels\/\.rels/);
  });

  it('refuses a second main part whose name differs only in case or in its path form', async () => {
    for (const twin of [
      'WORD/DOCUMENT.XML',
      './word/document.xml',
      '/word/document.xml',
      'word\\document.xml',
      'word/%64ocument.xml',
    ]) {
      const parts = {
        'word/document.xml': documentXml('Uno'),
        [twin]: documentXml('Due'),
      };
      await expect(parse(parts), `${twin} without rels`).rejects.toThrow(/more than one/);
      await expect(
        parse({ '_rels/.rels': rels('word/document.xml'), ...parts }),
        `${twin} with rels`,
      ).rejects.toThrow(/more than one/);
    }
  });

  it.each([
    'word/x/../document.xml',
    'word/%2e%2e/../document.xml',
    'word/a%2Fb/../document.xml',
    'word\\..\\x.xml',
    'word/%2E%2E/x.xml',
  ])('refuses an archive with the entry name %s', async (name) => {
    await expect(
      parse({
        '_rels/.rels': rels('word/document.xml'),
        'word/document.xml': documentXml('Uno'),
        [name]: documentXml('Due'),
      }),
    ).rejects.toThrow(/"\.\." segment/);
  });

  it.each(['_rels\\.rels', '_rels/%2Erels'])(
    'follows a relationships part named %s only to word/document.xml',
    async (name) => {
      const parts = {
        'word/document.xml': documentXml('Uno'),
        'word/real.xml': documentXml('Due'),
      };
      expect(await textOf({ [name]: rels('word/document.xml'), ...parts })).toBe('Uno');
      await expect(parse({ [name]: rels('word/real.xml'), ...parts })).rejects.toThrow(
        /unusual name/,
      );
    },
  );

  it('refuses twins whose lower case differs once a letter is decoded', async () => {
    await expect(
      parse({
        '_rels/.rels': rels('word/a\u03a3%41.xml'),
        'word/a\u03a3%41.xml': documentXml('Uno'),
        'word/a\u03c2%41.xml': documentXml('Due'),
      }),
    ).rejects.toThrow(/more than one/);
  });

  it('refuses a percent-encoded target when both spellings are in the archive', async () => {
    await expect(
      parse({
        '_rels/.rels': rels('word/%64ocument.xml'),
        'word/document.xml': documentXml('Uno'),
        'word/%64ocument.xml': documentXml('Due'),
      }),
    ).rejects.toThrow(/more than one/);
  });

  describe.each([
    'word/doc.xml',
    'word/doc%23.xml',
    'word/doc%3F.xml',
    'word/doc%.xml',
    'word/a%FF.xml',
  ])('a main part named %s', (name) => {
    it.each([
      ['upper case', name.toUpperCase()],
      ['a leading slash', `/${name}`],
      ['a leading ./', `./${name}`],
      ['a dot segment', name.replaceAll('/', '/./')],
      ['a backslash', name.replaceAll('/', '\\')],
      ['an encoded letter', name.replace('word', '%77ord')],
      ['an encoded slash', name.replaceAll('/', '%2F')],
    ])('is refused next to a twin with %s', async (_, twin) => {
      await expect(
        parse({
          '_rels/.rels': rels(name),
          [name]: documentXml('Uno'),
          [twin]: documentXml('Due'),
        }),
      ).rejects.toThrow(/more than one/);
    });

    it('is read when it is the only one, also with a leading slash', async () => {
      const parts = { '_rels/.rels': rels(`/${name}`), [`/${name}`]: documentXml('Uno') };
      expect(await textOf(parts)).toBe('Uno');
    });
  });

  it.each(['word/%64ocument.xml', 'word/100%.xml'])('reads the one part %s names', async (name) => {
    const entry = name.replaceAll('%64', 'd');
    const text = await textOf({ '_rels/.rels': rels(name), [entry]: documentXml('Uno') });
    expect(text).toBe('Uno');
  });

  it('refuses a second relationships part written with a backslash', async () => {
    await expect(
      parse({
        '_rels/.rels': rels('word/document.xml'),
        '_rels\\.rels': rels('word/real.xml'),
        'word/document.xml': documentXml('Uno'),
        'word/real.xml': documentXml('Due'),
      }),
    ).rejects.toThrow(/more than one _rels\/\.rels/);
  });

  it('reads a main part with another name, as some writers produce', async () => {
    const text = await textOf({
      '_rels/.rels': rels('word/document2.xml'),
      'word/document2.xml': documentXml('Atto di citazione'),
    });
    expect(text).toBe('Atto di citazione');
  });

  it.each(['/word/document.xml', './word/document.xml', 'word/../word/./document.xml'])(
    'normalises the target %s',
    async (target) => {
      const text = await textOf({
        '_rels/.rels': rels(target),
        'word/document.xml': documentXml('Testo'),
      });
      expect(text).toBe('Testo');
    },
  );

  it('still reads word/document.xml when the archive has no _rels/.rels', async () => {
    expect(await textOf({ 'word/document.xml': documentXml('Testo') })).toBe('Testo');
  });

  it.each([
    ['points outside the archive', rels('../word/document.xml')],
    ['points to a missing part', rels('word/missing.xml')],
    ['points to an external resource', rels('https://example.com/word/document.xml')],
    ['names two main parts', rels('word/document.xml', 'word/document.xml')],
    ['names no main part', rels()],
    ['is not valid XML', '<Relationships'],
  ])('refuses the file when _rels/.rels %s', async (_case, relationships) => {
    await expect(
      parse({ '_rels/.rels': relationships, 'word/document.xml': documentXml('Esca') }),
    ).rejects.toThrow(/main document/);
  });

  it('refuses the file when the target matches two parts that differ only in case', async () => {
    await expect(
      parse({
        '_rels/.rels': rels('word/real.xml'),
        'word/real.xml': documentXml('Uno'),
        'WORD/REAL.XML': documentXml('Due'),
      }),
    ).rejects.toThrow(/more than one word\/real\.xml/);
  });
});
