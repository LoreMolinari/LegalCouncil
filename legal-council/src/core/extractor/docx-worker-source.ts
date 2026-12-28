import { DOCX_ZIP_READER_SOURCE } from './docx-zip-worker-source.js';

/**
 * The code of the worker thread that reads the main document part (the part _rels/.rels names, or
 * word/document.xml) out of the DOCX archive (see docx-zip-worker-source.ts), parses it with
 * xml2js and walks its body. Unzipping runs here too, so the extraction timeout and memory watchdog
 * cover it.
 * xml2js builds the whole tree in memory, so a small archive inflating to millions of empty
 * elements costs seconds of CPU and gigabytes of heap; the worker keeps that off the main thread.
 * workerData: { xml2jsPath, fflatePath, limits, data }. Posts { ok: true, text } (empty text for a
 * corrupt archive or invalid XML) or { ok: false, message } for a refused archive.
 *
 * The walk goes through the body in document order with an explicit stack (deep nesting cannot
 * overflow the call stack). Every w:t counts, inside tables, hyperlinks, insertions, content
 * controls and smart tags alike. Skipped subtrees hold no document text: properties (tab stops),
 * deleted or moved-away text, field codes, fallbacks duplicating a textbox. A run formatted as
 * hidden is left out, and the first one in a paragraph leaves the marker [testo nascosto omesso].
 */
export const DOCX_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { parseStringPromise } = require(workerData.xml2jsPath);
const { Inflate } = require(workerData.fflatePath);
${DOCX_ZIP_READER_SOURCE}

const WORD_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);
const COMPATIBILITY_NAMESPACE = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const SKIPPED = new Set(['pPr', 'rPr', 'del', 'delText', 'moveFrom', 'instrText']);
const CHARACTERS = new Map([['tab', '\t'], ['br', '\n'], ['cr', '\n'], ['noBreakHyphen', '-']]);
const PARAGRAPH_END = Symbol('paragraph end');
const HIDDEN_END = Symbol('hidden run end');
const HIDDEN_MARKER = '[testo nascosto omesso]';
const NOT_HIDDEN = new Set(['0', 'false', 'off']);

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

// A run whose own properties hide it (w:vanish). Hiding a paragraph mark or web-only hiding
// (w:webHidden) leaves the text visible in the document, so those are read.
function isHiddenRun(node) {
  const vanish = wordChild(wordChild(node, 'rPr'), 'vanish');
  if (!vanish) return false;
  const value = Object.values(vanish.$ || {}).find(
    (attribute) => attribute.local === 'val' && WORD_NAMESPACES.has(attribute.uri),
  )?.value;
  return !NOT_HIDDEN.has(String(value).toLowerCase());
}

function bodyParagraphs(body) {
  const paragraphs = [];
  let current = '';
  let hiddenDepth = 0;
  let marked = false;
  // Hidden text is left out; the first in a paragraph leaves a marker so the reader knows.
  const add = (text) => {
    if (hiddenDepth === 0) current += text;
    else if (text !== '' && !marked) {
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
    if (node === HIDDEN_END) {
      hiddenDepth--;
      continue;
    }
    const name = wordName(node);
    if (SKIPPED.has(name) ||
        (node.$ns?.uri === COMPATIBILITY_NAMESPACE && node.$ns.local === 'Fallback')) continue;
    if (name === 't') add(characters(node));
    else if (CHARACTERS.has(name)) add(CHARACTERS.get(name));
    else {
      // Paragraphs inside a hidden run (a hidden text box) do not split the visible text.
      if (name === 'p' && hiddenDepth === 0) stack.push(PARAGRAPH_END);
      if (name === 'r' && isHiddenRun(node)) {
        hiddenDepth++;
        stack.push(HIDDEN_END);
      }
      for (const child of [...(node.$$ || [])].reverse()) stack.push(child);
    }
  }
  if (current !== '') paragraphs.push(current);
  return paragraphs;
}

async function extract() {
  const data = workerData.data;
  const xml = await readDocumentXml(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  if (!xml) return '';
  let parsed;
  try {
    // charsAsChildren keeps whitespace-only runs, which xml2js otherwise drops.
    parsed = await parseStringPromise(xml.toString('utf8'), {
      explicitChildren: true,
      preserveChildrenOrder: true,
      charsAsChildren: true,
      includeWhiteChars: true,
      xmlns: true,
    });
  } catch {
    return ''; // invalid document XML reads as no text
  }
  const root = parsed && Object.values(parsed).find((node) => wordName(node) === 'document');
  const body = root && (root.$$ || []).find((node) => wordName(node) === 'body');
  return body ? bodyParagraphs(body).join('\n\n') : '';
}

extract().then(
  (text) => parentPort.postMessage({ ok: true, text }),
  (err) => parentPort.postMessage({ ok: false, message: String((err && err.message) || err) }),
);
`;
