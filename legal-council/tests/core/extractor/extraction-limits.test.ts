import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { PdfParser } from '../../../src/core/extractor/pdf.js';
import type { DocumentSource } from '../../../src/types/extractor.js';
import { zlibDeflateBomb } from './bomb-fixtures.js';
import { pdfWithContentStream, pdfWithPages, pdfWithRepeatedKids } from './pdf-fixtures.js';

const source: DocumentSource = {
  filePath: 'limits.pdf',
  format: 'pdf',
  sizeBytes: 1,
  side: 'attore',
  classification: 'claim',
};

const GB = 1024 ** 3;

/** Run `work` while sampling the process resident memory every 10 ms; report the peak. */
async function withMemoryProbe<T>(
  work: () => Promise<T>,
): Promise<{ result: PromiseSettledResult<T>; peakRss: number }> {
  let peakRss = process.memoryUsage.rss();
  const timer = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage.rss());
  }, 10);
  const [result] = await Promise.allSettled([work()]);
  clearInterval(timer);
  return { result, peakRss: Math.max(peakRss, process.memoryUsage.rss()) };
}

describe('extraction resource limits', () => {
  it('refuses a PDF whose content stream inflates to gigabytes without inflating parent RSS', async () => {
    // A run of spaces: 2 GB decoded from about 13 MB.
    const data = pdfWithContentStream(zlibDeflateBomb(2 * GB, 0x20), 'FlateDecode');
    expect(data.length).toBeLessThan(15 * 1024 * 1024);
    const { result, peakRss } = await withMemoryProbe(() =>
      new PdfParser().parseBytes(source, data),
    );
    expect(result.status).toBe('rejected');
    expect(String((result as PromiseRejectedResult).reason)).toMatch(/more than .* of memory/);
    expect(peakRss).toBeLessThan(2 * GB);
  }, 60_000);

  it('refuses a PDF with more text than the cap', async () => {
    // Six pages of 4 MB of text each.
    const stream = zlibDeflateBomb(4 * 1024 * 1024, 0x61, {
      prefix: 'BT /F1 0.00001 Tf 20 250 Td (', // small enough to fit on the page
      suffix: ') Tj ET',
    });
    const data = pdfWithContentStream(stream, 'FlateDecode', 6);
    await expect(new PdfParser().parseBytes(source, data)).rejects.toThrow(
      /more than 20 million characters of text/,
    );
  }, 60_000);

  it('refuses a page of millions of text items at the text cap, before holding them all', async () => {
    // One page of five million lines of four characters: 25 million characters in about 60 kB.
    const lines = "(abcd)' ".repeat(5_000_000);
    const stream = deflateSync(
      Buffer.from(`BT /F1 0.00001 Tf 0.00002 TL 20 250 Td ${lines}ET`, 'latin1'),
    );
    const data = pdfWithContentStream(stream, 'FlateDecode');
    await expect(new PdfParser().parseBytes(source, data)).rejects.toThrow(
      /more than 20 million characters of text/,
    );
  }, 60_000);

  it('runs at most two extractions at once; a third waits for a free slot', async () => {
    // Each runs until its 500 ms timeout, which starts when the extraction does.
    const slow = pdfWithRepeatedKids(20_000, 2_000);
    const started = Date.now();
    const finished = await Promise.all(
      [1, 2, 3].map(() =>
        new PdfParser({ timeoutMs: 500 }).parseBytes(source, slow).then(
          () => Date.now() - started,
          () => Date.now() - started,
        ),
      ),
    );
    finished.sort((a, b) => a - b);
    expect(finished[1]!).toBeLessThan(900);
    expect(finished[2]!).toBeGreaterThanOrEqual(1_000);
  }, 20_000);

  it('still extracts an ordinary PDF after refusing one', async () => {
    const result = await new PdfParser().parseBytes(source, pdfWithPages(['Dopo il rifiuto']));
    expect(result.kind === 'text' && result.text).toContain('Dopo il rifiuto');
  });
});
