/** `lc runs results <run_id>` — the run's transcript. */

import type { Command } from 'commander';
import { openDb, closeDb } from '../../db/connection.js';
import * as runReads from '../../services/run-reads.js';
import { emitEvent, outputMode, printDocument, printLines } from '../output.js';
import { runResultsDocument, runResultsLines } from '../render.js';
import { requireRun } from './shared.js';

export function registerRunResults(runs: Command, program: Command): void {
  runs
    .command('results <run_id>')
    .description('Show run results')
    .option('--json', 'Output as JSON')
    .option('--transcript-only', 'Show only transcript')
    .action((runId: string, options: { json?: boolean; transcriptOnly?: boolean }) => {
      const mode = outputMode(program, { json: options.json });
      const db = openDb();
      try {
        const run = requireRun(db, mode, runId);
        const transcripts = runReads.transcriptRowsForRun(db, runId);
        printDocument(mode, runResultsDocument(runId, run, transcripts));
        printLines(mode, runResultsLines(runId, run, transcripts, Boolean(options.transcriptOnly)));
        emitEvent(mode, 'run_results', { run_id: runId, transcript_count: transcripts.length });
      } finally {
        closeDb();
      }
    });
}
