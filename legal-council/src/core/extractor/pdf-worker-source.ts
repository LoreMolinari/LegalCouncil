/**
 * The code of the worker thread that runs pdf.js. It is evaluated from a string so the same code
 * runs from the TypeScript sources under test and from dist/ without a separate worker file.
 * workerData: { pdfjsUrl, data, maxPages, maxTextChars }. Posts { ok, text, pageCount } or { ok: false, message }.
 */
export const PDF_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');

function tooMuchText() {
  const millions = workerData.maxTextChars / 1e6;
  return new Error('the PDF has more than ' + millions + ' million characters of text');
}

// Streams one page's text so a page with millions of text items is refused at the cap, not after
// all its items are held at once. Items are joined with newlines, as getTextContent() would give.
async function pageText(page, charsBefore) {
  const reader = page.streamTextContent().getReader();
  const chunks = [];
  let chars = charsBefore;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value.items.length === 0) continue;
    const chunk = value.items.map((item) => (typeof item.str === 'string' ? item.str : '')).join('\\n');
    chars += chunk.length + (chunks.length > 0 ? 1 : 0);
    if (chars > workerData.maxTextChars) throw tooMuchText();
    chunks.push(chunk);
  }
  return chunks.join('\\n');
}

async function extract() {
  const pdfjs = await import(workerData.pdfjsUrl);
  const task = pdfjs.getDocument({ data: workerData.data, useWasm: false });
  try {
    const pdf = await task.promise;
    const pageCount = pdf.numPages;
    if (pageCount > workerData.maxPages) {
      throw new Error('the PDF has more than ' + workerData.maxPages + ' pages');
    }
    const texts = [];
    let textChars = 0;
    for (let i = 1; i <= pageCount; i++) {
      const page = await pdf.getPage(i);
      try {
        const text = await pageText(page, textChars);
        textChars += text.length;
        texts.push(text);
      } finally {
        page.cleanup();
      }
    }
    await task.destroy();
    if (texts.every((text) => text.trim() === '')) return { text: '', pageCount };
    return { text: texts.join('\\n\\n--- PAGE BREAK ---\\n\\n'), pageCount };
  } catch (err) {
    // A page refused mid-stream leaves pdf.js waiting for a reader, so destroy() would never
    // settle. The child process exits after the reply, which also ends this thread.
    task.destroy();
    throw err;
  }
}

extract().then(
  (result) => parentPort.postMessage({ ok: true, ...result }),
  (err) => parentPort.postMessage({ ok: false, message: String((err && err.message) || err) }),
);
`;
