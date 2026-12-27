/** `lc runs status <run_id>` — the run row and its state. */

import type { Command } from 'commander';
import { openDb, closeDb } from '../../db/connection.js';
import { emitEvent, outputMode, printDocument, printLines } from '../output.js';
import { runStatusDocument, runStatusLines } from '../render.js';
import { requireRun } from './shared.js';

export function registerRunStatus(runs: Command, program: Command): void {
  runs
    .command('status <run_id>')
    .description('Check run status')
    .option('--json', 'Output as JSON')
    .action((runId: string, options: { json?: boolean }) => {
      const mode = outputMode(program, { json: options.json });
      const db = openDb();
      try {
        const run = requireRun(db, mode, runId);
        printDocument(mode, runStatusDocument(run));
        printLines(mode, runStatusLines(runId, run));
        emitEvent(mode, 'run_status', { run_id: runId, status: run.status });
      } finally {
        closeDb();
      }
    });
}
