/** `lc runs export <run_id> <format>` — write the run as json, ndjson, md, txt or pdf. */

import type { Command } from 'commander';
import { openDb, closeDb } from '../../db/connection.js';
import * as runReads from '../../services/run-reads.js';
import { LaunchRegistry } from '../../services/launch-registry.js';
import { exportRun, isReportLanguage, REPORT_LANGUAGES } from '../../services/run-export.js';
import { emitEvent, outputMode, printLines, type OutputMode } from '../output.js';
import { fail } from '../fail.js';
import { escapeControl } from '../format.js';
import { runExportContent, RUN_EXPORT_FORMATS } from '../render.js';
import { requireRun } from './shared.js';
import { writePrivateFile } from '../private-file.js';

async function generatePdf(
  db: ReturnType<typeof openDb>,
  runId: string,
  language: string,
  mode: OutputMode,
): Promise<Buffer> {
  if (!isReportLanguage(language)) {
    fail(mode, new Error(`PDF report language must be ${REPORT_LANGUAGES.join(' or ')}.`));
  }
  return (await exportRun(db, runId, 'pdf', new LaunchRegistry(), language)).content;
}

export function registerRunExport(runs: Command, program: Command): void {
  runs
    .command('export <run_id> <format>')
    .description('Export run results (json|ndjson|md|txt|pdf)')
    .option('--output <path>', 'Output file path')
    .option('--language <language>', `PDF report language (${REPORT_LANGUAGES.join('|')})`, 'it')
    .action(
      async (runId: string, format: string, options: { output?: string; language: string }) => {
        const mode = outputMode(program);
        const db = openDb();
        try {
          const run = requireRun(db, mode, runId);
          if (!RUN_EXPORT_FORMATS.includes(format)) {
            fail(mode, new Error(`Unknown format: "${format}". Use: json, ndjson, md, txt, pdf.`));
          }
          if (format === 'pdf' && !options.output) {
            fail(
              mode,
              new Error('PDF export requires --output; binary PDF cannot be written to stdout.'),
            );
          }
          if (mode === 'ndjson' && !options.output) {
            fail(mode, new Error('--ndjson export needs --output: stdout carries events only.'));
          }
          const transcripts = runReads.transcriptRowsForRun(db, runId);
          const content =
            format === 'pdf'
              ? await generatePdf(db, runId, options.language, mode)
              : (runExportContent(format, runId, run, transcripts) ?? '');

          if (options.output) {
            try {
              writePrivateFile(options.output, content);
            } catch (err) {
              fail(mode, err);
            }
            printLines(mode, [`Exported ${transcripts.length} entries to ${options.output}`]);
          } else {
            if (typeof content !== 'string') {
              fail(mode, new Error('Binary exports require an output file.'));
            }
            // JSON exports are already escaped by toJson; md and txt carry raw transcript text.
            const structured = format === 'json' || format === 'ndjson';
            printLines(mode, [structured ? content : escapeControl(content)]);
          }

          emitEvent(mode, 'run_exported', {
            run_id: runId,
            format,
            output_path: options.output,
            entry_count: transcripts.length,
          });
        } finally {
          closeDb();
        }
      },
    );
}
