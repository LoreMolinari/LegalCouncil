import { describe, expect, it } from 'vitest';
import { PdfParser } from '../../../src/core/extractor/pdf.js';
import type { DocumentSource } from '../../../src/types/extractor.js';
import { pdfWithPages, pdfWithRepeatedKids } from './pdf-fixtures.js';

const source: DocumentSource = {
  filePath: 'hostile.pdf',
  format: 'pdf',
  sizeBytes: 1,
  side: 'attore',
  classification: 'claim',
};

/** Run `work` while a 10 ms timer ticks on the main thread; report the longest gap between ticks. */
async function withTimerProbe<T>(
  work: () => Promise<T>,
): Promise<{ result: PromiseSettledResult<T>; worstGapMs: number; elapsedMs: number }> {
  let last = Date.now();
  let worstGapMs = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    worstGapMs = Math.max(worstGapMs, now - last);
    last = now;
  }, 10);
  const started = Date.now();
  const [result] = await Promise.allSettled([work()]);
  const elapsedMs = Date.now() - started;
  clearInterval(timer);
  worstGapMs = Math.max(worstGapMs, Date.now() - last);
  return { result, worstGapMs, elapsedMs };
}

describe('hostile PDF page trees', () => {
  it('refuses a PDF declaring more pages than the cap, quickly and without blocking the event loop', async () => {
    const data = pdfWithRepeatedKids(20_000);
    expect(data.length).toBeLessThan(150_000);
    const { result, worstGapMs, elapsedMs } = await withTimerProbe(() =>
      new PdfParser().parseBytes(source, data),
    );
    expect(result.status).toBe('rejected');
    expect(String((result as PromiseRejectedResult).reason)).toMatch(/more than 3000 pages/);
    expect(elapsedMs).toBeLessThan(5_000);
    expect(worstGapMs).toBeLessThan(1_000);
  }, 20_000);

  it('stops an extraction that runs past the timeout and keeps the main thread responsive', async () => {
    // Under the page cap, but every page load walks 20,000 kids: seconds of work.
    const data = pdfWithRepeatedKids(20_000, 2_000);
    const { result, worstGapMs, elapsedMs } = await withTimerProbe(() =>
      new PdfParser({ timeoutMs: 200 }).parseBytes(source, data),
    );
    expect(result.status).toBe('rejected');
    expect(String((result as PromiseRejectedResult).reason)).toMatch(/took too long/);
    expect(elapsedMs).toBeLessThan(3_000);
    expect(worstGapMs).toBeLessThan(1_000);
  }, 20_000);

  it('still extracts an ordinary PDF', async () => {
    const result = await new PdfParser().parseBytes(
      source,
      pdfWithPages(['Hello page one', 'Page two']),
    );
    expect(result.kind).toBe('text');
    expect(result.kind === 'text' && result.text).toContain('Hello page one');
    expect(result.kind === 'text' && result.text).toContain('Page two');
  });
});
