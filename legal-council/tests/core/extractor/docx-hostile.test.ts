import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { DocxParser } from '../../../src/core/extractor/docx.js';
import type { DocumentSource } from '../../../src/types/extractor.js';

const SOURCE: DocumentSource = {
  filePath: 'hostile.docx',
  format: 'docx',
  sizeBytes: 1,
  side: 'attore',
  classification: 'claim',
};

/** A small DOCX whose word/document.xml is close to 20 MB of empty elements. */
function docxOfEmptyElements(): Buffer {
  const open =
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>';
  const close = '</w:body></w:document>';
  const filler = '<a/>'.repeat((20 * 1024 * 1024 - open.length - close.length) / 4 - 1);
  return Buffer.from(
    zipSync({ 'word/document.xml': Buffer.from(open + filler + close) }, { level: 9 }),
  );
}

/** Run `work` while a 10 ms timer ticks on the main thread; report the longest gap between ticks. */
async function withTimerProbe<T>(
  work: () => Promise<T>,
): Promise<{ result: PromiseSettledResult<T>; worstGapMs: number }> {
  let last = Date.now();
  let worstGapMs = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    worstGapMs = Math.max(worstGapMs, now - last);
    last = now;
  }, 10);
  const [result] = await Promise.allSettled([work()]);
  clearInterval(timer);
  worstGapMs = Math.max(worstGapMs, Date.now() - last);
  return { result, worstGapMs };
}

describe('hostile DOCX XML', () => {
  it('parses millions of empty elements without stalling the main thread', async () => {
    const data = docxOfEmptyElements();
    expect(data.length).toBeLessThan(100_000);
    const { result, worstGapMs } = await withTimerProbe(() =>
      new DocxParser().parseBytes(SOURCE, data),
    );
    if (result.status === 'fulfilled') expect(result.value.kind).toBe('no_text');
    expect(worstGapMs).toBeLessThan(1_000);
  }, 60_000);

  it('stops an extraction that runs past the timeout', async () => {
    const { result } = await withTimerProbe(() =>
      new DocxParser({ timeoutMs: 50 }).parseBytes(SOURCE, docxOfEmptyElements()),
    );
    expect(result.status).toBe('rejected');
    expect(String((result as PromiseRejectedResult).reason)).toMatch(/took too long/);
  }, 20_000);

  it('reads elements named after Object.prototype members as plain elements, not text', async () => {
    const body =
      '<w:p><w:r><w:t>before</w:t></w:r><constructor/><toString/><__proto__/>' +
      '<hasOwnProperty/><valueOf/><w:r><w:t>after</w:t></w:r></w:p>';
    const xml =
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body>${body}</w:body></w:document>`;
    const data = Buffer.from(zipSync({ 'word/document.xml': Buffer.from(xml) }));
    const result = await new DocxParser().parseBytes(SOURCE, data);
    expect(result.kind === 'text' && result.text).toBe('beforeafter');
  });
});
