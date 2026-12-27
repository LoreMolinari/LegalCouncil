/** `lc runs compare <run_id1> <run_id2>` — two runs side by side. */

import type { Command } from 'commander';
import { openDb, closeDb } from '../../db/connection.js';
import * as runReads from '../../services/run-reads.js';
import { emitEvent, outputMode, printDocument, printLines } from '../output.js';
import { compareDocument, compareLines } from '../render.js';
import { requireRun } from './shared.js';

export function registerRunCompare(runs: Command, program: Command): void {
  runs
    .command('compare <run_id1> <run_id2>')
    .description('Compare two runs')
    .option('--json', 'Output as JSON')
    .action((runId1: string, runId2: string, options: { json?: boolean }) => {
      const mode = outputMode(program, { json: options.json });
      const db = openDb();
      try {
        const run1 = requireRun(db, mode, runId1);
        const run2 = requireRun(db, mode, runId2);
        const t1 = runReads.transcriptRowsForRun(db, runId1);
        const t2 = runReads.transcriptRowsForRun(db, runId2);
        printDocument(mode, compareDocument(runId1, run1, t1, runId2, run2, t2));
        printLines(mode, compareLines(runId1, run1, t1, runId2, run2, t2));
        emitEvent(mode, 'runs_compared', { run1: runId1, run2: runId2 });
      } finally {
        closeDb();
      }
    });
}
