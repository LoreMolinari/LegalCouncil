// Text a reader may not see: it is kept, and the parser says that it is there.

import { describe, expect, it } from 'vitest';
import { docDefaults, docxWithStyles, parseDocx, style } from './docx-style-fixtures.js';

async function isFlagged(body: string, styles = ''): Promise<boolean> {
  const result = await parseDocx(docxWithStyles(body, styles));
  if (result.kind !== 'text') throw new Error(`expected text, got ${result.kind}`);
  expect(result.text).toContain('Testo');
  return result.possiblyInvisible === true;
}

const run = (rPr: string, text = 'Testo') => `<w:r><w:rPr>${rPr}</w:rPr><w:t>${text}</w:t></w:r>`;
const p = (content: string, pPr = '') => `<w:p><w:pPr>${pPr}</w:pPr>${content}</w:p>`;
const table = (content: string, tcPr = '', tblPr = '') =>
  `<w:tbl><w:tblPr>${tblPr}</w:tblPr><w:tr><w:tc><w:tcPr>${tcPr}</w:tcPr>${content}</w:tc></w:tr></w:tbl>`;
/** Shows every run but the one with "Testo", so that only that one is judged. */
const onlyTesto = (body: string) =>
  body.replace(/<w:rPr><\/w:rPr><w:t>(?!Testo)/g, '<w:rPr><w:vanish w:val="0"/></w:rPr><w:t>');
const color = (value: string) => `<w:color w:val="${value}"/>`;
const fill = (value: string) => `<w:shd w:val="clear" w:color="auto" w:fill="${value}"/>`;

const WHITE = run(color('FFFFFF'));

describe('DOCX text that may be invisible', () => {
  it.each([
    ['no formatting', '', false],
    ['white', color('FFFFFF'), true],
    ['near-white', color('f2f2f2'), true],
    ['the white theme colour', '<w:color w:val="000000" w:themeColor="background1"/>', true],
    [
      'a grey shade of the white theme colour',
      '<w:color w:val="7F7F7F" w:themeColor="background1" w:themeShade="80"/>',
      false,
    ],
    ['light grey that can be read', color('A6A6A6'), false],
    ['the automatic colour', color('auto'), false],
    ['black', color('000000'), false],
    ['white on a black highlight', color('FFFFFF') + '<w:highlight w:val="black"/>', false],
    ['white on a yellow highlight', color('FFFFFF') + '<w:highlight w:val="yellow"/>', true],
    ['white on a dark run', color('FFFFFF') + fill('1F3864'), false],
    ['white on a solid black pattern', color('FFFFFF') + '<w:shd w:val="solid"/>', false],
    [
      'white on a 90% black pattern',
      color('FFFFFF') + '<w:shd w:val="pct90" w:color="auto" w:fill="auto"/>',
      false,
    ],
    ['black on a black run', color('000000') + fill('000000'), true],
    ['1 pt', '<w:sz w:val="2"/>', true],
    ['3.5 pt', '<w:sz w:val="7"/>', true],
    ['4 pt', '<w:sz w:val="8"/>', false],
    ['2 pt with a unit', '<w:sz w:val="2pt"/>', true],
    ['1 cm', '<w:sz w:val="1cm"/>', false],
  ])('flags a run with %s: %s', async (_name, rPr, expected) => {
    expect(await isFlagged(p(run(rPr)))).toBe(expected);
  });

  it.each([
    ['a dark paragraph', p(WHITE, fill('000000')), false],
    ['a light paragraph', p(WHITE, fill('FAFAFA')), true],
    ['a dark cell', table(p(WHITE), fill('1F3864')), false],
    ['a cell with no fill', table(p(WHITE), fill('auto')), true],
    ['a light paragraph in a dark cell', table(p(WHITE, fill('FFFFFF')), fill('000000')), true],
    ['a clear paragraph in a dark cell', table(p(WHITE, fill('auto')), fill('000000')), false],
    ['a dark table', table(p(WHITE), '', fill('000000')), false],
    ['a table inside a dark cell', table(table(p(WHITE)) + p(''), fill('000000')), false],
    ['the text after a dark cell', table(p(run('')), fill('000000')) + p(WHITE), true],
  ])('compares white text with %s', async (_name, body, expected) => {
    expect(await isFlagged(body)).toBe(expected);
  });

  it('follows colour, size and shading through styles', async () => {
    const styles =
      docDefaults('<w:rPr><w:sz w:val="22"/></w:rPr>') +
      style('character', 'White', `<w:rPr>${color('FFFFFF')}</w:rPr>`) +
      style('character', 'Kid', '', 'White') +
      style('character', 'Tiny', '<w:rPr><w:sz w:val="2"/></w:rPr>') +
      style('paragraph', 'Dark', `<w:pPr>${fill('000000')}</w:pPr>`);
    const kid = run('<w:rStyle w:val="Kid"/>');
    expect(await isFlagged(p(kid), styles)).toBe(true);
    expect(await isFlagged(p(kid, '<w:pStyle w:val="Dark"/>'), styles)).toBe(false);
    expect(await isFlagged(p(run(`<w:rStyle w:val="Kid"/>${color('auto')}`)), styles)).toBe(false);
    expect(await isFlagged(p(run('<w:rStyle w:val="Tiny"/>')), styles)).toBe(true);
    expect(await isFlagged(p(run('<w:rStyle w:val="Tiny"/><w:sz w:val="20"/>')), styles)).toBe(
      false,
    );
  });

  it('accepts white text in a table whose style has a dark header row', async () => {
    const styles = style(
      'table',
      'Grid',
      `<w:tblStylePr w:type="firstRow"><w:tcPr>${fill('4472C4')}</w:tcPr></w:tblStylePr>`,
    );
    const tblStyle = '<w:tblStyle w:val="Grid"/>';
    expect(await isFlagged(table(p(WHITE), '', tblStyle), styles)).toBe(false);
    expect(await isFlagged(table(p(WHITE), fill('FFFFFF'), tblStyle), styles)).toBe(true);
    expect(await isFlagged(table(p(WHITE)), styles)).toBe(true);
  });

  it.each([
    ['hides it', '<w:rPr><w:vanish/></w:rPr>', '', true],
    ['makes it white', `<w:rPr>${color('FFFFFF')}</w:rPr>`, '', true],
    ['makes it tiny', '<w:rPr><w:sz w:val="2"/></w:rPr>', '', true],
    [
      'makes it white on a dark fill',
      `<w:rPr>${color('FFFFFF')}</w:rPr><w:tcPr>${fill('4472C4')}</w:tcPr>`,
      '',
      false,
    ],
    ['hides it but the run shows it', '<w:rPr><w:vanish/></w:rPr>', '<w:vanish w:val="0"/>', false],
    [
      'makes it white but the run is red',
      `<w:rPr>${color('FFFFFF')}</w:rPr>`,
      color('FF0000'),
      false,
    ],
  ])('keeps text whose table style %s in some cells', async (_name, part, rPr, expected) => {
    const styles =
      style('table', 'Grid', `<w:tblStylePr w:type="firstRow">${part}</w:tblStylePr>`) +
      style('table', 'Kid', '', 'Grid');
    const body = table(p(run(rPr)), '', '<w:tblStyle w:val="Kid"/>');
    expect(await isFlagged(body, styles)).toBe(expected);
  });

  it.each([
    ['a paragraph style', 'paragraph', false],
    ['the default paragraph style', 'paragraph', true],
    ['a character style', 'character', false],
  ] as const)(
    'flags text hidden in some cells although %s does not hide it',
    async (_name, type, byDefault) => {
      const styles =
        style(
          'table',
          'Grid',
          '<w:tblStylePr w:type="firstRow"><w:rPr><w:vanish/></w:rPr></w:tblStylePr>',
        ) + style(type, 'Shown', '<w:rPr><w:vanish w:val="0"/></w:rPr>', '', byDefault);
      const content =
        type === 'character'
          ? p(run('<w:rStyle w:val="Shown"/>'))
          : p(run(''), byDefault ? '' : '<w:pStyle w:val="Shown"/>');
      expect(await isFlagged(table(content, '', '<w:tblStyle w:val="Grid"/>'), styles)).toBe(true);
    },
  );

  describe('in a table whose style formats some cells', () => {
    const white = `<w:rPr>${color('FFFFFF')}</w:rPr>`;
    const dark = `<w:tcPr>${fill('4472C4')}</w:tcPr>`;
    const part = (type: string, content: string) =>
      `<w:tblStylePr w:type="${type}">${content}</w:tblStylePr>`;
    /** A 3 by 3 table with this cell in the given place, and rows wrapped in this element. */
    const grid = (row: number, column: number, cell: string, wrap = (rows: string) => rows) => {
      const plain = `<w:tc>${p(run('', 'Altro'))}</w:tc>`;
      const rows = [0, 1, 2].map((y) => {
        const cells = [0, 1, 2].map((x) => (y === row && x === column ? cell : plain));
        return `<w:tr>${cells.join('')}</w:tr>`;
      });
      return `<w:tbl><w:tblPr><w:tblStyle w:val="Grid"/></w:tblPr>${wrap(rows.join(''))}</w:tbl>`;
    };
    const shaded = `<w:tc><w:tcPr>${fill('FFF2CC')}</w:tcPr>${p(run(''))}</w:tc>`;
    const direct = `<w:tc>${p(WHITE)}</w:tc>`;
    const inContent = (rows: string) => `<w:sdt><w:sdtContent>${rows}</w:sdtContent></w:sdt>`;

    it.each([
      ['a light body cell', 'firstRow', 1, 1, shaded, false],
      ['a light header cell', 'firstRow', 0, 1, shaded, true],
      ['a light cell of the last row', 'lastRow', 2, 1, shaded, true],
      ['a light cell above the last row', 'lastRow', 1, 1, shaded, false],
      ['a light cell of the first column', 'firstCol', 1, 0, shaded, true],
      ['a light cell of the last column', 'lastCol', 1, 2, shaded, true],
      ['a light cell between the columns', 'lastCol', 1, 1, shaded, false],
      ['a light corner', 'nwCell', 0, 0, shaded, true],
      ['a light cell beside the corner', 'nwCell', 0, 1, shaded, false],
      ['a light cell that a band may cover', 'band1Horz', 1, 1, shaded, true],
      ['direct white text in a dark header', 'firstRow', 0, 1, direct, false],
      ['direct white text below a dark header', 'firstRow', 1, 1, direct, true],
    ])('judges %s (%s)', async (_name, type, row, column, cell, expected) => {
      const styles = style('table', 'Grid', part(type, white + dark));
      expect(await isFlagged(grid(row, column, cell), styles)).toBe(expected);
      expect(await isFlagged(grid(row, column, cell, inContent), styles)).toBe(expected);
    });

    const tr = (cells: string, trPr = '') => `<w:tr><w:trPr>${trPr}</w:trPr>${cells}</w:tr>`;
    const tc = (text: string, tcPr = '') =>
      `<w:tc><w:tcPr>${tcPr}</w:tcPr>${p(run('', text))}</w:tc>`;
    const row = tr(tc('Altro') + tc('Altro') + tc('Altro'));
    const header = '<w:tblHeader/>';
    it.each([
      [
        'a second repeating header row',
        'firstRow',
        tr(tc('A'), header) + tr(tc('Testo'), header) + row,
        '',
        true,
      ],
      [
        'a row below the header rows',
        'firstRow',
        tr(tc('A'), header) + tr(tc('Testo')) + row,
        '',
        false,
      ],
      [
        'a header mark further down',
        'firstRow',
        row + row + tr(tc('Testo'), header) + row,
        '',
        false,
      ],
      [
        'a cell merged up to the end',
        'lastCol',
        row + tr(tc('A') + tc('Testo', '<w:hMerge w:val="restart"/>') + tc('', '<w:hMerge/>')),
        '',
        true,
      ],
      [
        'a cell before a deleted one',
        'lastCol',
        row + tr(tc('A') + tc('Testo') + tc('B', '<w:cellDel/>')),
        '',
        true,
      ],
      [
        'a cell merged into the last row',
        'lastRow',
        tr(tc('Testo', '<w:vMerge w:val="restart"/>')) + tr(tc('', '<w:vMerge/>')),
        '',
        true,
      ],
      [
        'the last cell of a right-to-left table',
        'firstCol',
        row + tr(tc('A') + tc('B') + tc('Testo')),
        '<w:bidiVisual/>',
        true,
      ],
      [
        'the middle of a right-to-left table',
        'firstCol',
        row + tr(tc('A') + tc('Testo') + tc('B')),
        '<w:bidiVisual/>',
        false,
      ],
    ])('judges text in %s (%s)', async (_name, type, rows, tblPr, expected) => {
      const styles = style('table', 'Grid', part(type, '<w:rPr><w:vanish/></w:rPr>'));
      const body = `<w:tbl><w:tblPr><w:tblStyle w:val="Grid"/>${tblPr}</w:tblPr>${rows}</w:tbl>`;
      const result = await parseDocx(docxWithStyles(onlyTesto(body), styles));
      expect(result).toMatchObject({ kind: 'text', text: expect.stringContaining('Testo') });
      expect('possiblyInvisible' in result).toBe(expected);
    });

    it('takes the first row that is not deleted as the header', async () => {
      const deleted = '<w:tr><w:trPr><w:del/></w:trPr><w:tc><w:p/></w:tc></w:tr>';
      const body = grid(0, 1, shaded, (rows) => deleted + rows);
      expect(await isFlagged(body, style('table', 'Grid', part('firstRow', white + dark)))).toBe(
        true,
      );
    });
  });

  it('compares the text colour of some cells with what is really behind the text', async () => {
    const tblStyle = '<w:tblStyle w:val="Grid"/>';
    const white = `<w:rPr>${color('FFFFFF')}</w:rPr>`;
    const dark = `<w:tcPr>${fill('4472C4')}</w:tcPr>`;
    const header = style(
      'table',
      'Grid',
      `<w:tblStylePr w:type="firstRow">${white}${dark}</w:tblStylePr>`,
    );
    expect(await isFlagged(table(p(run('')), '', tblStyle), header)).toBe(false);
    expect(await isFlagged(table(p(run('')), fill('FFFFFF'), tblStyle), header)).toBe(true);
    expect(await isFlagged(table(p(run('')), fill('auto'), tblStyle), header)).toBe(true);
    expect(await isFlagged(table(p(run(''), fill('FFFFFF')), '', tblStyle), header)).toBe(true);
    const lightPart = `${white}${dark}<w:tblStylePr w:type="firstRow"><w:tcPr>${fill('FFFFFF')}</w:tcPr></w:tblStylePr>`;
    expect(
      await isFlagged(table(p(run('')), '', tblStyle), style('table', 'Grid', lightPart)),
    ).toBe(true);
  });

  it('reads nested tables with many shaded parts without copying their colours', async () => {
    const part = `<w:tblStylePr w:type="firstRow"><w:tcPr>${fill('4472C4')}</w:tcPr></w:tblStylePr>`;
    let body = p(run(''));
    for (let depth = 0; depth < 300; depth++) body = table(body, '', '<w:tblStyle w:val="Grid"/>');
    expect(await isFlagged(body, style('table', 'Grid', part.repeat(3000)))).toBe(false);
  });

  it('does not flag blank or hidden text', async () => {
    const blank = run(color('FFFFFF') + '<w:sz w:val="2"/>', '  ');
    const hidden = run(color('FFFFFF') + '<w:vanish/>', 'nascosto');
    expect(await isFlagged(p(blank + hidden + run('')))).toBe(false);
  });
});
