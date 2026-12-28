import { afterEach, describe, expect, it } from 'vitest';
import { closeDb } from '../../src/db/connection.js';
import { exportRun } from '../../src/services/run-export.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { PdfParser } from '../../src/core/extractor/pdf.js';
import { openInsightsDb, seedCase, seedRun } from '../core/insights/fixtures.js';
import { appendTranscriptFixture } from '../helpers/db-fixtures.js';

describe('run export service PDF', () => {
  afterEach(() => closeDb());

  it('renders a PDF buffer for a run with generated outcomes and its full transcript', async () => {
    const db = openInsightsDb();
    seedCase(db, 'pdf-export-case');
    const ruling = `FATTI: È stata presentata una domanda.\nDIRITTO: Art. 1218 c.c.\nDISPOSITIVO: Accoglie la domanda. ${'Descrizione della prova acquisita. '.repeat(700)} Fine contenuto simulato.`;
    seedRun(db, 'pdf-export-case', {
      id: 'pdf-export-run',
      subRuns: [
        {
          id: 'pdf-export-run-1',
          normalized: 'favourable',
          ruling,
          spendUsd: 0.25,
        },
      ],
    });

    const artifact = await exportRun(db, 'pdf-export-run', 'pdf', new LaunchRegistry());
    expect(artifact.format).toBe('pdf');
    expect(artifact.contentType).toBe('application/pdf');
    expect(artifact.content.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(artifact.content.subarray(-6).toString('ascii')).toContain('%%EOF');
    const parsed = await new PdfParser().parseBytes(
      {
        filePath: '/tmp/run-report.pdf',
        format: 'pdf',
        sizeBytes: artifact.content.byteLength,
        side: '',
        classification: 'other',
      },
      artifact.content,
    );
    expect(parsed.kind).toBe('text');
    if (parsed.kind === 'text') {
      expect(parsed.text).toContain('Rapporto di simulazione');
      expect(parsed.text).toContain('Punti di forza e debolezza');
      expect(parsed.text).toContain('Fatti');
      expect(parsed.text).toContain('giudice');
      expect(parsed.text).toContain('È stata presentata una domanda');
      expect(parsed.text).toContain('Diritto');
      expect(parsed.text).toContain('Fine contenuto simulato');
      expect(parsed.pageCount).toBeGreaterThan(1);
    }

    const english = await exportRun(db, 'pdf-export-run', 'pdf', new LaunchRegistry(), 'en');
    const parsedEnglish = await new PdfParser().parseBytes(
      {
        filePath: '/tmp/run-report-en.pdf',
        format: 'pdf',
        sizeBytes: english.content.byteLength,
        side: '',
        classification: 'other',
      },
      english.content,
    );
    expect(parsedEnglish.kind).toBe('text');
    if (parsedEnglish.kind === 'text') {
      expect(parsedEnglish.text).toContain('Simulation report');
      expect(parsedEnglish.text).toContain('Strengths and weaknesses');
      expect(parsedEnglish.text).toContain('Complete transcript');
    }
  });

  it('lets timers run while it writes a large transcript, from the rows read at the start', async () => {
    const db = openInsightsDb();
    seedCase(db, 'pdf-yield-case');
    seedRun(db, 'pdf-yield-case', {
      id: 'pdf-yield-run',
      subRuns: [
        { id: 'pdf-yield-run-1', normalized: 'favourable', ruling: 'DISPOSITIVO: Accoglie.' },
      ],
    });
    for (let index = 0; index < 150; index += 1) {
      appendTranscriptFixture(db, {
        run_id: 'pdf-yield-run-1',
        actor: 'attore',
        act_type: 'written',
        content: `Memoria ${index}. ${'Argomento della parte. '.repeat(60)}`,
        is_ai_generated: true,
      });
    }
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
      if (ticks === 1) {
        appendTranscriptFixture(db, {
          run_id: 'pdf-yield-run-1',
          actor: 'giudice',
          act_type: 'written',
          content: 'Voce aggiunta durante la esportazione.',
          is_ai_generated: true,
        });
      }
    }, 0);
    let artifact;
    try {
      artifact = await exportRun(db, 'pdf-yield-run', 'pdf', new LaunchRegistry());
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(0);
    const parsed = await new PdfParser().parseBytes(
      {
        filePath: '/tmp/run-report-yield.pdf',
        format: 'pdf',
        sizeBytes: artifact.content.byteLength,
        side: '',
        classification: 'other',
      },
      artifact.content,
    );
    expect(parsed.kind).toBe('text');
    if (parsed.kind === 'text') {
      expect(parsed.text).toContain('Memoria 149.');
      expect(parsed.text).not.toContain('Voce aggiunta durante la esportazione');
    }
  });
});

const UNTRUSTED = [
  '<img src="https://example.test/pixel.png"> &lt;b&gt;',
  '![pixel](https://example.test/pixel.png) and [link](https://example.test/)',
  '[ref]: https://example.test/ref',
  '# Not our heading',
  '> Not our disclaimer',
  'Underlined',
  '===',
  '`<code>` \\[escaped\\]',
].join('\n');

describe('run export service Markdown', () => {
  afterEach(() => closeDb());

  function seedUntrustedRun() {
    const db = openInsightsDb();
    seedCase(db, 'md-export-case');
    seedRun(db, 'md-export-case', {
      id: 'md-export-run',
      subRuns: [{ id: 'md-export-run-1', normalized: 'favourable', ruling: UNTRUSTED }],
    });
    return db;
  }

  it('makes raw HTML, links, images and line markers in untrusted text inert', async () => {
    const db = seedUntrustedRun();
    const { content } = await exportRun(db, 'md-export-run', 'md', new LaunchRegistry());

    expect(content).toMatch(/^# Run md-export-run \(completed\)\n\n> Simulazione generata da IA/);
    expect(content).toContain('\n## Sentenza md-export-run-1\n');
    expect(content).toContain('\n### Dispositivo\n');
    expect(content).toContain('\n## Trascrizione\n');
    expect(content).toContain('\\<img src="https://example.test/pixel.png"\\> \\&lt;b\\&gt;');
    expect(content).toContain('!\\[pixel\\](https://example.test/pixel.png)');
    expect(content).toContain('\n\\[ref\\]: https://example.test/ref\n');
    expect(content).toContain('\n\\# Not our heading\n');
    expect(content).toContain('\n\\> Not our disclaimer\n');
    expect(content).toContain('\nUnderlined\n\\===\n');
    expect(content).toContain('\\`\\<code\\>\\` \\\\\\[escaped\\\\\\]');
    expect(content).not.toMatch(/[^\\]<img/);
    expect(content).not.toMatch(/[^\\]!?\[(pixel|link|ref)\]/);
  });

  it.each(['json', 'ndjson', 'txt'] as const)('leaves the %s export verbatim', async (format) => {
    const db = seedUntrustedRun();
    const { content } = await exportRun(db, 'md-export-run', format, new LaunchRegistry());
    expect(content).toContain(format === 'txt' ? UNTRUSTED : JSON.stringify(UNTRUSTED));
  });
});
