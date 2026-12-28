/**
 * Worker code (a string, spliced into DOCX_WORKER_SOURCE) that reads the styles part of a DOCX and
 * answers how a style formats text.
 *
 * The rules are those of ECMA-376 Part 1, 17.7.2 (hierarchy), 17.7.3 (toggle properties) and
 * 17.7.4 (styles), with the differences Microsoft documents for Word in [MS-OI29500] 2.1.230,
 * 2.1.242 and 2.1.246:
 * - A style takes what it does not set from the style it is based on, if that has the same type.
 * - Text without a style gets the default style of the type, the last one marked as default.
 * - Of two styles with one id, the first counts.
 * - Word ignores the content of the styles named in EMPTY_STYLES.
 *
 * The styles also give the colour, size and shading of text (see docx-appearance-worker-source.ts).
 * Shading that a table style gives to some cells only, such as a header row, is listed on its own:
 * which cells get it is not worked out.
 *
 * Expects `parseStringPromise` from xml2js and the helpers of docx-worker-source.ts in scope.
 */
export const DOCX_STYLES_SOURCE = String.raw`
const EMPTY_STYLES = new Set(['NoList', 'DefaultParagraphFont', 'TableNormal']);

// What run properties set. A name that is undefined is not set at this level.
function runFormat(rPr) {
  return {
    hidden: switchValue(wordChild(rPr, 'vanish')),
    color: textColor(wordChild(rPr, 'color')),
    points: fontPoints(wordChild(rPr, 'sz')),
    highlight: highlightColor(wordChild(rPr, 'highlight')),
    shade: shadeColor(wordChild(rPr, 'shd')),
  };
}

// The shading of the element with these properties (w:pPr, w:tcPr or w:tblPr).
function shadeOf(node, properties) {
  return shadeColor(wordChild(wordChild(node, properties), 'shd'));
}

function styleFormat(node) {
  const partShades = (node.$$ || [])
    .filter((child) => wordName(child) === 'tblStylePr')
    .map((part) => shadeOf(part, 'tcPr'))
    .filter(Boolean);
  return {
    ...runFormat(wordChild(node, 'rPr')),
    paragraphShade: shadeOf(node, 'pPr'),
    tableShade: shadeOf(node, 'tcPr') ?? shadeOf(node, 'tblPr'),
    partShades: partShades.length > 0 ? partShades : undefined,
  };
}

function readStyle(node) {
  const id = wordAttribute(node, 'styleId');
  return {
    id,
    type: wordAttribute(node, 'type') ?? 'paragraph',
    basedOn: wordAttribute(wordChild(node, 'basedOn'), 'val'),
    format: EMPTY_STYLES.has(id) ? {} : styleFormat(node),
  };
}

// The styles of a w:styles element, or none without one.
class Styles {
  constructor(root) {
    this.byId = new Map();
    this.defaultStyles = new Map();
    this.resolved = new Map();
    const defaults = wordChild(wordChild(root, 'docDefaults'), 'rPrDefault');
    this.defaults = runFormat(wordChild(defaults, 'rPr'));
    for (const node of root?.$$ || []) {
      if (wordName(node) !== 'style') continue;
      const style = readStyle(node);
      if (style.id !== undefined && !this.byId.has(style.id)) this.byId.set(style.id, style);
      const isDefault = wordAttribute(node, 'default');
      if (isDefault !== undefined && isOn(isDefault)) this.defaultStyles.set(style.type, style);
    }
  }

  // The format of a style with what it inherits. Without an id, that of the default style.
  format(type, id) {
    const key = id === undefined ? type : type + ' ' + id;
    let format = this.resolved.get(key);
    if (!format) {
      const style = id === undefined ? this.defaultStyles.get(type) : this.byId.get(id);
      format = this.inherited(type, style);
      this.resolved.set(key, format);
    }
    return format;
  }

  inherited(type, style) {
    const format = {};
    const seen = new Set();
    // Styles based on each other are not allowed in Word: the chain ends where it repeats.
    while (style && style.type === type && !seen.has(style)) {
      seen.add(style);
      for (const [name, value] of Object.entries(style.format)) {
        if (format[name] === undefined) format[name] = value;
      }
      style = this.byId.get(style.basedOn);
    }
    return format;
  }
}

// Whether text is hidden. A direct setting wins. Otherwise the document default holds, a table
// style replaces it, and a paragraph or character style that differs from the default toggles it.
function isHidden(direct, character, paragraph, table, defaults) {
  if (direct.hidden !== undefined) return direct.hidden;
  const initial = defaults.hidden ?? false;
  let hidden = table.hidden ?? initial;
  for (const level of [paragraph, character]) {
    if ((level.hidden ?? initial) !== initial) hidden = !hidden;
  }
  return hidden;
}

async function readStyles(xml) {
  if (!xml) return new Styles();
  const root = await parseXml(xml).catch(() => undefined);
  if (!root || wordName(root) !== 'styles') throw new ZipRefusal('the styles part is not valid');
  return new Styles(root);
}
`;
