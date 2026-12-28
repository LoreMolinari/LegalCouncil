import { DOCX_APPEARANCE_SOURCE } from './docx-appearance-worker-source.js';
import { DOCX_STYLES_SOURCE } from './docx-styles-worker-source.js';
import { DOCX_ZIP_READER_SOURCE } from './docx-zip-worker-source.js';

/**
 * The code of the worker thread that reads the main document part (the part _rels/.rels names, or
 * word/document.xml) out of the DOCX archive (see docx-zip-worker-source.ts), parses it with
 * xml2js and walks its body. The styles part is read first, because a style can hide text (see
 * docx-styles-worker-source.ts). Unzipping runs here too, so the extraction timeout and memory watchdog
 * cover it.
 * xml2js builds the whole tree in memory, so a small archive inflating to millions of empty
 * elements costs seconds of CPU and gigabytes of heap; the worker keeps that off the main thread.
 * workerData: { xml2jsPath, fflatePath, limits, data }. Posts
 * { ok: true, text, possiblyInvisible } (empty text for a corrupt archive or invalid XML) or
 * { ok: false, message } for a refused archive.
 *
 * The walk goes through the body in document order with an explicit stack (deep nesting cannot
 * overflow the call stack). Every w:t counts, inside tables, hyperlinks, insertions, content
 * controls and smart tags alike. Skipped subtrees hold no document text: properties (tab stops),
 * deleted or moved-away text, field codes, fallbacks duplicating a textbox. A run hidden by its own
 * formatting or by a style is left out, and the first one in a paragraph leaves the marker
 * [testo nascosto omesso].
 * Text a reader may miss for its colour or size is kept, and sets possiblyInvisible (see
 * docx-appearance-worker-source.ts).
 */
export const DOCX_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { parseStringPromise } = require(workerData.xml2jsPath);
const { Inflate } = require(workerData.fflatePath);
${DOCX_ZIP_READER_SOURCE}
${DOCX_APPEARANCE_SOURCE}
${DOCX_STYLES_SOURCE}

const WORD_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);
const COMPATIBILITY_NAMESPACE = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const SKIPPED = new Set(['pPr', 'rPr', 'del', 'delText', 'moveFrom', 'instrText']);
const CHARACTERS = new Map([['tab', '\t'], ['br', '\n'], ['cr', '\n'], ['noBreakHyphen', '-']]);
const PARAGRAPH_END = Symbol('paragraph end');
const CONTEXT_END = Symbol('context end');
const HIDDEN_MARKER = '[testo nascosto omesso]';
const OFF = new Set(['0', 'false', 'off']);

function wordName(node) {
  const namespace = node.$ns;
  return WORD_NAMESPACES.has(namespace?.uri) ? namespace.local : '';
}

function characters(node) {
  return (node.$$ || []).map((child) => child._ || '').join('');
}

function wordChild(node, name) {
  return (node?.$$ || []).find((child) => wordName(child) === name);
}

function wordAttribute(node, name) {
  return Object.values(node?.$ || {}).find(
    (attribute) => attribute.local === name && WORD_NAMESPACES.has(attribute.uri),
  )?.value;
}

function isOn(value) {
  return !OFF.has(String(value).toLowerCase());
}

// An on/off property: undefined when it is not there, on when it has no value.
function switchValue(node) {
  return node && isOn(wordAttribute(node, 'val'));
}

function styleId(node, properties, reference) {
  return wordAttribute(wordChild(wordChild(node, properties), reference), 'val');
}

// What is behind text once an element with this shading (undefined: not set, null: none) is entered.
function shaded(outer, shade) {
  return shade ? { ...outer, backgrounds: [shade], isCovered: true } : outer;
}

// The formatting that applies inside a table, paragraph or run. Hiding a paragraph mark or web-only
// hiding (w:webHidden) leaves the text visible in the document, so those are read.
const CONTEXTS = {
  tbl: (node, outer, styles) => {
    const table = styles.format('table', styleId(node, 'tblPr', 'tblStyle'));
    const { backgrounds } = shaded(outer, shadeOf(node, 'tblPr') ?? table.tableShade);
    return {
      ...outer,
      table,
      behindTable: outer.backgrounds,
      isCovered: false,
      backgrounds: extremes([
        ...backgrounds,
        ...table.parts.map((part) => part.tableShade).filter(Boolean),
      ]),
    };
  },
  tc: (node, outer) => {
    const shade = shadeOf(node, 'tcPr');
    // A cell set to no fill shows what is behind the table, not the fill of the table style.
    if (shade === null) return { ...outer, backgrounds: outer.behindTable, isCovered: true };
    return shaded(outer, shade);
  },
  p: (node, outer, styles) => {
    const paragraph = styles.format('paragraph', styleId(node, 'pPr', 'pStyle'));
    const direct = shadeOf(node, 'pPr');
    return shaded({ ...outer, paragraph }, direct === undefined ? paragraph.paragraphShade : direct);
  },
  r: (node, outer, styles) => {
    const direct = runFormat(wordChild(node, 'rPr'));
    const character = styles.format('character', styleId(node, 'rPr', 'rStyle'));
    const { paragraph, table } = outer;
    // All of a hidden run is hidden, with any text box in it.
    const hidden =
      outer.hidden || isHidden(direct, character, paragraph, table, styles.defaults);
    const stronger = [direct, character, paragraph];
    const weaker = [table, styles.defaults];
    const faint =
      isFaint([...stronger, ...weaker], outer.backgrounds) ||
      table.parts.some(
        (part) =>
          (part.hidden !== undefined &&
            isHidden(direct, character, paragraph, part, styles.defaults)) ||
          isFaintInPart(part, stronger, weaker, outer),
      );
    return { ...outer, hidden, faint };
  },
};

function readBody(body, styles) {
  const paragraphs = [];
  let current = '';
  let possiblyInvisible = false;
  let context = {
    hidden: false, faint: false, paragraph: {}, table: { parts: [] }, backgrounds: [WHITE], behindTable: [WHITE],
    isCovered: false,
  };
  const outerContexts = [];
  let marked = false;
  // Hidden text is left out; the first in a paragraph leaves a marker so the reader knows.
  const add = (text) => {
    if (!context.hidden) {
      current += text;
      if (context.faint && text.trim() !== '') possiblyInvisible = true;
    } else if (text !== '' && !marked) {
      current += HIDDEN_MARKER;
      marked = true;
    }
  };
  const stack = [...(body.$$ || [])].reverse();
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === PARAGRAPH_END) {
      paragraphs.push(current);
      current = '';
      marked = false;
      continue;
    }
    if (node === CONTEXT_END) {
      context = outerContexts.pop();
      continue;
    }
    const name = wordName(node);
    if (SKIPPED.has(name) ||
        (node.$ns?.uri === COMPATIBILITY_NAMESPACE && node.$ns.local === 'Fallback')) continue;
    if (name === 't') add(characters(node));
    else if (CHARACTERS.has(name)) add(CHARACTERS.get(name));
    else {
      // Paragraphs inside a hidden run (a hidden text box) do not split the visible text.
      if (name === 'p' && !context.hidden) stack.push(PARAGRAPH_END);
      if (Object.hasOwn(CONTEXTS, name)) {
        outerContexts.push(context);
        context = CONTEXTS[name](node, context, styles);
        stack.push(CONTEXT_END);
      }
      for (const child of [...(node.$$ || [])].reverse()) stack.push(child);
    }
  }
  if (current !== '') paragraphs.push(current);
  return { text: paragraphs.join('\n\n'), possiblyInvisible };
}

// The root element of a part. Rejects when it is not valid XML.
async function parseXml(xml) {
  // charsAsChildren keeps whitespace-only runs, which xml2js otherwise drops.
  const parsed = await parseStringPromise(xml.toString('utf8'), {
    explicitChildren: true,
    preserveChildrenOrder: true,
    charsAsChildren: true,
    includeWhiteChars: true,
    xmlns: true,
  });
  return parsed ? Object.values(parsed)[0] : undefined;
}

async function extract() {
  const data = workerData.data;
  const parts = await readWordParts(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  if (!parts) return { text: '' };
  const styles = await readStyles(parts.styles);
  // Invalid document XML reads as no text.
  const root = await parseXml(parts.document).catch(() => undefined);
  const body = root && wordName(root) === 'document' && wordChild(root, 'body');
  return body ? readBody(body, styles) : { text: '' };
}

extract().then(
  (result) => parentPort.postMessage({ ok: true, ...result }),
  (err) => parentPort.postMessage({ ok: false, message: String((err && err.message) || err) }),
);
`;
