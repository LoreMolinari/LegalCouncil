// Text a style hides, by the rules of ECMA-376 Part 1, 17.7.2 and 17.7.3, as Word applies them.

import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { rawDeflateBomb, zipOf } from './bomb-fixtures.js';
import {
  docDefaults,
  docxWithStyles,
  documentXml,
  parseDocx,
  relationships,
  style,
  STYLES_TYPE,
  textOfDocx,
} from './docx-style-fixtures.js';

const MARKER = '[testo nascosto omesso]';
const HIDDEN = '<w:rPr><w:vanish/></w:rPr>';
const SHOWN = '<w:rPr><w:vanish w:val="0"/></w:rPr>';

/** "Prima" in a paragraph with these properties, in a run with these properties. */
const paragraph = (pPr: string, rPr: string) =>
  `<w:p><w:pPr>${pPr}</w:pPr><w:r><w:rPr>${rPr}</w:rPr><w:t>Testo</w:t></w:r></w:p>`;
const pStyle = (id: string) => `<w:pStyle w:val="${id}"/>`;
const rStyle = (id: string) => `<w:rStyle w:val="${id}"/>`;

const hiddenP = style('paragraph', 'HiddenP', HIDDEN);
const hiddenC = style('character', 'HiddenC', HIDDEN);

describe('DOCX text hidden by a style', () => {
  it.each([
    ['a character style', hiddenC, '', rStyle('HiddenC'), MARKER],
    ['a paragraph style', hiddenP, pStyle('HiddenP'), '', MARKER],
    [
      'a parent style',
      hiddenC + style('character', 'Kid', '', 'HiddenC'),
      '',
      rStyle('Kid'),
      MARKER,
    ],
    [
      'a parent style the child turns off',
      hiddenC + style('character', 'Kid', SHOWN, 'HiddenC'),
      '',
      rStyle('Kid'),
      'Testo',
    ],
    ['the default paragraph style', style('paragraph', 'N', HIDDEN, '', true), '', '', MARKER],
    [
      'the last of two default paragraph styles',
      style('paragraph', 'A', '', '', true) + style('paragraph', 'B', HIDDEN, '', true),
      '',
      '',
      MARKER,
    ],
    [
      'a default paragraph style without an id',
      `<w:style w:type="paragraph" w:default="1">${HIDDEN}</w:style>`,
      '',
      '',
      MARKER,
    ],
    [
      'no style without an id that is not a default',
      `<w:style w:type="paragraph">${HIDDEN}</w:style>`,
      '',
      '',
      'Testo',
    ],
    ['the document defaults', docDefaults(HIDDEN), '', '', MARKER],
    ['no style that exists', hiddenC, '', rStyle('Missing'), 'Testo'],
    ['a style of another type', hiddenP, '', rStyle('HiddenP'), 'Testo'],
    [
      'a parent of another type',
      hiddenP + style('character', 'Kid', '', 'HiddenP'),
      '',
      rStyle('Kid'),
      'Testo',
    ],
    [
      'the first of two styles with one id',
      style('character', 'Twin', HIDDEN) + style('character', 'Twin', ''),
      '',
      rStyle('Twin'),
      MARKER,
    ],
    [
      'DefaultParagraphFont, whose content Word ignores',
      style('character', 'DefaultParagraphFont', HIDDEN, '', true),
      '',
      '',
      'Testo',
    ],
  ])('follows %s', async (_name, styles, pPr, rPr, expected) => {
    expect(await textOfDocx(docxWithStyles(paragraph(pPr, rPr), styles))).toBe(expected);
  });

  it('lets a direct setting win over styles and defaults', async () => {
    const styles = docDefaults(HIDDEN) + hiddenP + hiddenC;
    const shown = paragraph(pStyle('HiddenP'), `${rStyle('HiddenC')}<w:vanish w:val="0"/>`);
    expect(await textOfDocx(docxWithStyles(shown, styles))).toBe('Testo');
    const hidden = paragraph(pStyle('HiddenP'), `${rStyle('HiddenC')}<w:vanish/>`);
    expect(await textOfDocx(docxWithStyles(hidden, hiddenP + hiddenC))).toBe(MARKER);
  });

  it('toggles between a paragraph and a character style that both hide', async () => {
    const both = paragraph(pStyle('HiddenP'), rStyle('HiddenC'));
    expect(await textOfDocx(docxWithStyles(both, hiddenP + hiddenC))).toBe('Testo');
  });

  it('toggles on the levels that differ from hidden document defaults, as Word does', async () => {
    const shownP = style('paragraph', 'ShownP', SHOWN);
    const shownC = style('character', 'ShownC', SHOWN);
    const styles = docDefaults(HIDDEN) + hiddenP + shownP + shownC;
    const textWith = (pPr: string, rPr: string) =>
      textOfDocx(docxWithStyles(paragraph(pPr, rPr), styles));
    expect(await textWith(pStyle('HiddenP'), '')).toBe(MARKER);
    expect(await textWith(pStyle('ShownP'), '')).toBe('Testo');
    expect(await textWith(pStyle('ShownP'), rStyle('ShownC'))).toBe(MARKER);
  });

  it('applies a table style to the text in its table only', async () => {
    const table = (content: string) =>
      `<w:tbl><w:tblPr><w:tblStyle w:val="HiddenT"/></w:tblPr><w:tr><w:tc>${content}</w:tc></w:tr></w:tbl>`;
    const styles = style('table', 'HiddenT', HIDDEN) + hiddenP;
    const body =
      table(paragraph('', '')) + table(paragraph(pStyle('HiddenP'), '')) + paragraph('', '');
    expect(await textOfDocx(docxWithStyles(body, styles))).toBe(`${MARKER}\n\nTesto\n\nTesto`);
  });

  it('ends on styles based on each other', async () => {
    const styles =
      style('character', 'A', '', 'B') +
      style('character', 'B', '', 'A') +
      style('character', 'C', HIDDEN, 'C');
    const body = paragraph('', rStyle('A')) + paragraph('', rStyle('C'));
    expect(await textOfDocx(docxWithStyles(body, styles))).toBe(`Testo\n\n${MARKER}`);
  });

  it('refuses a chain of styles longer than any real document has', async () => {
    const chain = (length: number) =>
      style('character', 'S0', HIDDEN) +
      Array.from({ length: length - 1 }, (_, i) =>
        style('character', `S${i + 1}`, '', `S${i}`),
      ).join('');
    const last = (length: number) =>
      textOfDocx(docxWithStyles(paragraph('', rStyle(`S${length - 1}`)), chain(length)));
    expect(await last(100)).toBe(MARKER);
    await expect(last(101)).rejects.toThrow(/styles/);
  });

  it('refuses more styles than Word opens', async () => {
    const styles = (count: number) =>
      Array.from({ length: count }, (_, i) => style('character', `S${i}`, '')).join('');
    expect(await textOfDocx(docxWithStyles(paragraph('', ''), styles(4079)))).toBe('Testo');
    await expect(textOfDocx(docxWithStyles(paragraph('', ''), styles(4080)))).rejects.toThrow(
      /styles part/,
    );
  });

  it.each([
    ['the style hides and wholeTable shows', HIDDEN, SHOWN, MARKER, undefined],
    ['only wholeTable hides', '', HIDDEN, 'Testo', true],
  ])('does not trust wholeTable, which Word ignores: %s', async (_name, own, whole, text, flag) => {
    const styles = style(
      'table',
      'T',
      `${own}<w:tblStylePr w:type="wholeTable">${whole}</w:tblStylePr>`,
    );
    const body =
      '<w:tbl><w:tblPr><w:tblStyle w:val="T"/></w:tblPr><w:tr><w:tc>' +
      `${paragraph('', '')}</w:tc></w:tr></w:tbl>`;
    expect(await parseDocx(docxWithStyles(body, styles))).toMatchObject({
      text,
      ...(flag && { possiblyInvisible: true }),
    });
  });
});

describe('DOCX styles part', () => {
  const body = paragraph('', rStyle('HiddenC'));
  const stylesXml = docxWithStyles('', hiddenC)['word/styles.xml']!;

  it('is found through the relationships of the main part, wherever they are', async () => {
    const packageRels = relationships('officeDocument', 'main/atto.xml');
    for (const target of ['../look/s.xml', '/look/s.xml']) {
      const text = await textOfDocx({
        '_rels/.rels': packageRels,
        'main/atto.xml': documentXml(body),
        'main/_rels/atto.xml.rels': relationships('styles', target),
        'look/s.xml': stylesXml,
      });
      expect(text, target).toBe(MARKER);
    }
  });

  it('is optional', async () => {
    const main = { 'word/document.xml': documentXml(body) };
    expect(await textOfDocx(main)).toBe('Testo');
    // A styles part that no relationship names is not used.
    expect(await textOfDocx({ ...main, 'word/styles.xml': stylesXml })).toBe('Testo');
    const rels = { 'word/_rels/document.xml.rels': relationships('styles', 'styles.xml') };
    expect(await textOfDocx({ ...main, ...rels })).toBe('Testo');
  });

  it.each([
    ['two parts that differ in case', { 'word/STYLES.xml': 'x' }, /more than one word\/styles/],
    ['invalid XML', { 'word/styles.xml': '<w:styles' }, /styles part/],
    ['another root element', { 'word/styles.xml': documentXml('') }, /styles part/],
    ['unreadable relationships', { 'word/_rels/document.xml.rels': '<x' }, /relationships/],
    [
      'a target outside the archive',
      { 'word/_rels/document.xml.rels': relationships('styles', '../../styles.xml') },
      /styles part/,
    ],
    [
      'two styles relationships',
      { 'word/_rels/document.xml.rels': relationships('styles', 'styles.xml', 'b.xml') },
      /styles part/,
    ],
  ])('is refused with %s', async (_name, parts, message) => {
    await expect(parseDocx({ ...docxWithStyles(body, hiddenC), ...parts })).rejects.toThrow(
      message,
    );
  });

  it('is refused when its relationships part has an unusual name', async () => {
    const parts: Record<string, string> = docxWithStyles(body, hiddenC);
    const rels = parts['word/_rels/document.xml.rels']!;
    delete parts['word/_rels/document.xml.rels'];
    await expect(parseDocx({ ...parts, 'word\\_rels\\document.xml.rels': rels })).rejects.toThrow(
      /unusual name/,
    );
  });

  it('has the size limits of the main part', async () => {
    const files = docxWithStyles(body, hiddenC);
    const bomb = {
      name: 'word/styles.xml',
      deflated: rawDeflateBomb(64 * 1024 * 1024),
      claimedSize: 100,
    };
    delete (files as Record<string, string>)['word/styles.xml'];
    const { deflateRawSync } = await import('node:zlib');
    const entries = Object.entries(files).map(([name, xml]) => ({
      name,
      deflated: deflateRawSync(xml),
      claimedSize: Buffer.byteLength(xml),
    }));
    await expect(parseDocx(zipOf([...entries, bomb]))).rejects.toThrow(
      /word\/styles\.xml is larger than it declares/,
    );
  }, 20_000);

  it('reads the strict namespaces too', async () => {
    const strict = (xml: string) =>
      xml
        .replaceAll(
          'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
          'http://purl.oclc.org/ooxml/wordprocessingml/main',
        )
        .replaceAll(STYLES_TYPE, 'http://purl.oclc.org/ooxml/officeDocument/relationships/styles');
    const files = Object.entries(docxWithStyles(body, hiddenC)).map(
      ([name, xml]) => [name, Buffer.from(strict(xml))] as const,
    );
    expect(await textOfDocx(Buffer.from(zipSync(Object.fromEntries(files))))).toBe(MARKER);
  });
});
