// The parsers return a typed result: { kind: 'text' } with the text, or { kind: 'no_text' } when the
// document has none (a scanned PDF, a blank file). Nothing downstream sees an empty text.

import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PdfParser } from '../../../src/core/extractor/pdf.js';
import { TextParser } from '../../../src/core/extractor/text.js';
import { ExtractionPipeline, NO_TEXT_MESSAGE } from '../../../src/core/extractor/index.js';
import type { DocumentSource } from '../../../src/types/extractor.js';
import { pdfWithPages } from './pdf-fixtures.js';

function withFile<T>(name: string, data: Buffer, run: (source: DocumentSource) => Promise<T>) {
  const directory = mkdtempSync(join(tmpdir(), 'lc-parse-'));
  const filePath = join(directory, name);
  writeFileSync(filePath, data);
  return run({
    filePath,
    format: name.endsWith('.pdf') ? 'pdf' : 'text',
    sizeBytes: data.length,
    side: 'attore',
    classification: 'claim',
  }).finally(() => rmSync(directory, { recursive: true, force: true }));
}

describe('typed parse result', () => {
  it('text parser returns { kind: "text", text } for a file with content', async () => {
    const result = await withFile('atto.txt', Buffer.from('  Ricorso al giudice.  \n'), (source) =>
      new TextParser().parse(source),
    );
    expect(result).toMatchObject({ kind: 'text', text: 'Ricorso al giudice.', side: 'attore' });
  });

  it('text parser returns no_text for a blank file', async () => {
    const result = await withFile('vuoto.md', Buffer.from(' \n\t\n'), (source) =>
      new TextParser().parse(source),
    );
    expect(result).toEqual({ kind: 'no_text' });
  });

  it('pdf parser returns the text of a text-based PDF', async () => {
    const result = await withFile('contratto.pdf', pdfWithPages(['Contratto di locazione']), (s) =>
      new PdfParser().parse(s),
    );
    expect(result.kind).toBe('text');
    if (result.kind !== 'text') throw new Error('expected text');
    expect(result.text).toContain('Contratto di locazione');
    expect(result.pageCount).toBe(1);
  });

  it('pdf parser returns no_text for a scanned PDF, whatever its page count', async () => {
    for (const pages of [[null], [null, null, null]]) {
      const result = await withFile('scansione.pdf', pdfWithPages(pages), (s) =>
        new PdfParser().parse(s),
      );
      expect(result).toEqual({ kind: 'no_text' });
    }
  });

  it('parseBytes gives the same result as parse for the same bytes', async () => {
    const data = pdfWithPages(['Fatti del caso']);
    const source: DocumentSource = {
      filePath: 'fatti.pdf',
      format: 'pdf',
      sizeBytes: data.length,
      side: 'convenuto',
      classification: 'claim',
    };
    const result = await new PdfParser().parseBytes(source, data);
    expect(result).toMatchObject({ kind: 'text', side: 'convenuto' });
  });

  it('the extraction pipeline stops at a scanned PDF instead of sending an empty document', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-pipeline-'));
    try {
      const filePath = join(directory, 'scansione.pdf');
      writeFileSync(filePath, pdfWithPages([null]));
      const calls: unknown[] = [];
      const pipeline = new ExtractionPipeline({
        aiProvider: { extract: async (context: unknown) => (calls.push(context), '{}') },
      });
      const result = await pipeline.run(
        'scan-case',
        [{ filePath, format: 'pdf', sizeBytes: 1, side: 'attore', classification: 'claim' }],
        'civil',
        'attore',
      );
      expect(result.success).toBe(false);
      expect(result.dossier).toBeNull();
      expect(result.events.find((e) => e.status === 'failed')?.message).toBe(NO_TEXT_MESSAGE);
      expect(calls).toHaveLength(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('names the refusal: no extractable text and scanned PDFs are not supported', () => {
    expect(NO_TEXT_MESSAGE).toContain('no extractable text');
    expect(NO_TEXT_MESSAGE).toContain('scanned PDFs are not supported');
  });
});
