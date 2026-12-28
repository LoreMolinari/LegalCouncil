import { describe, it, expect } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { zipSync } from 'fflate';
import { DocxParser } from '../../../src/core/extractor/docx.js';
import type { DocumentSource } from '../../../src/types/extractor.js';
import { rawDeflateBomb, zipOf } from './bomb-fixtures.js';

const SOURCE: DocumentSource = {
  filePath: 'memory.docx',
  format: 'docx',
  sizeBytes: 1,
  side: 'attore',
  classification: 'claim',
};

const XML =
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
  '<w:p><w:r><w:t>Testo.</w:t></w:r></w:p></w:body></w:document>';

const RELS =
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Target="word/document.xml" ' +
  'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"/>' +
  '</Relationships>';

/** A deflated ZIP whose central directory declares `declared[name]` as that entry's uncompressed size. */
function zipDeclaring(files: Record<string, string>, declared: Record<string, number>): Buffer {
  const input: Record<string, Uint8Array> = {};
  for (const [name, text] of Object.entries(files)) input[name] = Buffer.from(text);
  const zip = Buffer.from(zipSync(input, { level: 6 }));
  for (let at = 0; at < zip.length - 46; at++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) continue;
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    if (declared[name] !== undefined) zip.writeUInt32LE(declared[name], at + 24);
  }
  return zip;
}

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
  clearInterval(timer);
  worstGapMs = Math.max(worstGapMs, Date.now() - last);
  return { result, worstGapMs, elapsedMs: Date.now() - started };
}

function documentEntry(xml = XML): { name: string; deflated: Buffer; claimedSize: number } {
  return { name: 'word/document.xml', deflated: deflateRawSync(xml), claimedSize: xml.length };
}

describe('DOCX zip-bomb guard', () => {
  it('refuses word/document.xml inflating past its claimed size, without blocking the main thread', async () => {
    // Claims 100 bytes, inflates to 1 GB.
    const bomb = {
      name: 'word/document.xml',
      deflated: rawDeflateBomb(1024 ** 3),
      claimedSize: 100,
    };
    const data = zipOf([bomb]);
    expect(data.length).toBeLessThan(8 * 1024 * 1024);
    const { result, worstGapMs, elapsedMs } = await withTimerProbe(() =>
      new DocxParser().parseBytes(SOURCE, data),
    );
    expect(result.status).toBe('rejected');
    expect(String((result as PromiseRejectedResult).reason)).toMatch(/larger than it declares/);
    expect(elapsedMs).toBeLessThan(5_000);
    expect(worstGapMs).toBeLessThan(1_000);
  }, 60_000);

  it('refuses word/document.xml inflating past 20 MB even when it claims more', async () => {
    const bomb = {
      name: 'word/document.xml',
      deflated: rawDeflateBomb(64 * 1024 * 1024),
      claimedSize: 20 * 1024 * 1024,
    };
    await expect(new DocxParser().parseBytes(SOURCE, zipOf([bomb]))).rejects.toThrow(/larger than/);
  }, 20_000);

  it('refuses an archive with more than one word/document.xml', async () => {
    const data = zipOf([documentEntry(), documentEntry()]);
    await expect(new DocxParser().parseBytes(SOURCE, data)).rejects.toThrow(
      /more than one word\/document\.xml/,
    );
  });

  it('refuses an archive with more than 10,000 entries', async () => {
    const filler = Array.from({ length: 10_000 }, (_, index) => ({
      name: `word/media/${index}.bin`,
      deflated: deflateRawSync(''),
      claimedSize: 0,
    }));
    const data = zipOf([documentEntry(), ...filler]);
    await expect(new DocxParser().parseBytes(SOURCE, data)).rejects.toThrow(
      /more than 10000 entries/,
    );
  });

  it('reads a hand-built archive with one word/document.xml', async () => {
    const result = await new DocxParser().parseBytes(SOURCE, zipOf([documentEntry()]));
    expect(result.kind === 'text' && result.text).toBe('Testo.');
  });

  it('rejects word/document.xml declaring more than 20 MB uncompressed', async () => {
    const data = zipDeclaring(
      { 'word/document.xml': XML },
      { 'word/document.xml': 21 * 1024 * 1024 },
    );
    await expect(new DocxParser().parseBytes(SOURCE, data)).rejects.toThrow(/larger than 20 MB/);
  });

  it('refuses _rels/.rels declaring more than 20 MB uncompressed', async () => {
    const data = zipDeclaring(
      { '_rels/.rels': RELS, 'word/document.xml': XML },
      { '_rels/.rels': 21 * 1024 * 1024 },
    );
    await expect(new DocxParser().parseBytes(SOURCE, data)).rejects.toThrow(
      /_rels\/\.rels is larger than 20 MB/,
    );
  });

  it('refuses _rels/.rels inflating past its claimed size', async () => {
    const bomb = {
      name: '_rels/.rels',
      deflated: rawDeflateBomb(64 * 1024 * 1024),
      claimedSize: 100,
    };
    await expect(
      new DocxParser().parseBytes(SOURCE, zipOf([bomb, documentEntry()])),
    ).rejects.toThrow(/_rels\/\.rels is larger than it declares/);
  }, 20_000);

  it('refuses an archive with more than one _rels/.rels', async () => {
    const relsEntry = {
      name: '_rels/.rels',
      deflated: deflateRawSync(RELS),
      claimedSize: RELS.length,
    };
    await expect(
      new DocxParser().parseBytes(SOURCE, zipOf([relsEntry, relsEntry, documentEntry()])),
    ).rejects.toThrow(/more than one _rels\/\.rels/);
  });

  it('reads word/document.xml through _rels/.rels', async () => {
    const data = zipDeclaring({ '_rels/.rels': RELS, 'word/document.xml': XML }, {});
    const result = await new DocxParser().parseBytes(SOURCE, data);
    expect(result.kind === 'text' && result.text).toBe('Testo.');
  });

  it('never inflates entries other than word/document.xml', async () => {
    // A 4 GB declared size would fail allocation if the entry were extracted.
    const data = zipDeclaring(
      { 'word/document.xml': XML, 'word/media/bomb.bin': 'x'.repeat(1000) },
      { 'word/media/bomb.bin': 0xfffffff0 },
    );
    const result = await new DocxParser().parseBytes(SOURCE, data);
    expect(result.kind === 'text' && result.text).toBe('Testo.');
  });

  it('still treats a corrupt archive as having no text', async () => {
    const result = await new DocxParser().parseBytes(SOURCE, Buffer.from('PK not a zip'));
    expect(result.kind).toBe('no_text');
  });
});
