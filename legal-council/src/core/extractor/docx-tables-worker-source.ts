/**
 * Worker code (a string, spliced into DOCX_WORKER_SOURCE) that works out which parts of a table
 * style may apply to a cell: a header row only covers the first row, a corner only one cell.
 *
 * When in doubt a part counts as applying, so that text it may hide is flagged: for the bands, for
 * a row or cell in unexpected markup, and for parts that the table itself switches off (w:tblLook).
 *
 * Expects the helpers of docx-worker-source.ts in scope.
 */
export const DOCX_TABLES_SOURCE = String.raw`
const WRAPPERS = new Set(['sdt', 'sdtContent', 'customXml', 'ins', 'smartTag']);

// The rows of a table or the cells of a row, also when content controls or markup wrap them.
// Deleted rows are left out: Word shows the table without them.
function placesOf(node, name) {
  const found = [];
  const stack = [node];
  while (stack.length > 0) {
    const next = stack.pop();
    if (next !== node && wordName(next) === name) {
      if (!wordChild(wordChild(next, 'trPr'), 'del')) found.push(next);
    } else if (next === node || WRAPPERS.has(wordName(next))) {
      for (const child of [...(next.$$ || [])].reverse()) stack.push(child);
    }
  }
  return { known: new Set(found), first: found[0], last: found[found.length - 1] };
}

function placeIn(places, node) {
  const isKnown = places.known.has(node);
  return { isFirst: !isKnown || node === places.first, isLast: !isKnown || node === places.last };
}

function mayCover(type, row, column) {
  switch (type) {
    case 'firstRow': return row.isFirst;
    case 'lastRow': return row.isLast;
    case 'firstCol': return column.isFirst;
    case 'lastCol': return column.isLast;
    case 'nwCell': return row.isFirst && column.isFirst;
    case 'neCell': return row.isFirst && column.isLast;
    case 'swCell': return row.isLast && column.isFirst;
    case 'seCell': return row.isLast && column.isLast;
    default: return true;
  }
}

// What is behind text once an element with this shading (undefined: not set, null: none) is entered.
function shaded(outer, shade) {
  return shade ? { ...outer, backgrounds: [shade], isCovered: true } : outer;
}

// The backgrounds of a cell without its own fill: that of the table, or of a part.
function withPartFills(backgrounds, parts) {
  return extremes([...backgrounds, ...parts.map((part) => part.tableShade).filter(Boolean)]);
}

const TABLE_CONTEXTS = {
  tbl: (node, outer, styles) => {
    const table = styles.format('table', styleId(node, 'tblPr', 'tblStyle'));
    const { backgrounds } = shaded(outer, shadeOf(node, 'tblPr') ?? table.tableShade);
    // A table without parts needs no places.
    const rows = table.parts.length > 0 ? placesOf(node, 'tr') : undefined;
    return {
      ...outer,
      table,
      parts: table.parts,
      rows,
      row: undefined,
      behindTable: outer.backgrounds,
      tableBackgrounds: backgrounds,
      isCovered: false,
      backgrounds: withPartFills(backgrounds, table.parts),
    };
  },
  tr: (node, outer) =>
    outer.rows
      ? { ...outer, row: placeIn(outer.rows, node), cells: placesOf(node, 'tc') }
      : outer,
  tc: (node, outer) => {
    const shade = shadeOf(node, 'tcPr');
    let cell = outer;
    if (outer.row) {
      const column = placeIn(outer.cells, node);
      const parts = outer.table.parts.filter((part) => mayCover(part.type, outer.row, column));
      cell = { ...outer, parts, backgrounds: withPartFills(outer.tableBackgrounds, parts) };
    }
    // A cell set to no fill shows what is behind the table, not the fill of the table style.
    if (shade === null) return { ...cell, backgrounds: outer.behindTable, isCovered: true };
    return shaded(cell, shade);
  },
};
`;
