/**
 * The code of the worker thread that runs pdf.js. It is evaluated from a string so the same code
 * runs from the TypeScript sources under test and from dist/ without a separate worker file.
 * workerData: { pdfjsUrl, data, maxPages, maxTextChars }. Posts { ok, text, pageCount } or { ok: false, message }.
 */
export const PDF_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');

async function extract() {
  const pdfjs = await import(workerData.pdfjsUrl);
  const task = pdfjs.getDocument({ data: workerData.data, isEvalSupported: false });
  const pdf = await task.promise.catch(async (err) => {
    await task.destroy();
    throw err;
  });
  try {
    const pageCount = pdf.numPages;
    if (pageCount > workerData.maxPages) {
      throw new Error('the PDF has more than ' + workerData.maxPages + ' pages');
    }
    const texts = [];
    let textChars = 0;
    for (let i = 1; i <= pageCount; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => (typeof item.str === 'string' ? item.str : ''))
        .join('\\n');
      textChars += text.length;
      if (textChars > workerData.maxTextChars) {
        const millions = workerData.maxTextChars / 1e6;
        throw new Error('the PDF has more than ' + millions + ' million characters of text');
      }
      texts.push(text);
    }
    if (texts.every((text) => text.trim() === '')) return { text: '', pageCount };
    return { text: texts.join('\\n\\n--- PAGE BREAK ---\\n\\n'), pageCount };
  } finally {
    await pdf.destroy();
  }
}

extract().then(
  (result) => parentPort.postMessage({ ok: true, ...result }),
  (err) => parentPort.postMessage({ ok: false, message: String((err && err.message) || err) }),
);
`;
