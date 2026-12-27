/** `lc runs launch <run_id>` — execute a run's simulation. */

import type { Command } from 'commander';
import { openDb, closeDb } from '../../db/connection.js';
import { ServiceError } from '../../services/errors.js';
import { emitEvent, outputMode } from '../output.js';
import { fail } from '../fail.js';
import { launchRun, type RunLaunchOptions } from './launch-report.js';

export function registerRunLaunch(runs: Command, program: Command): void {
  runs
    .command('launch <run_id>')
    .description('Launch a run (execute simulation). Ctrl+C stops it after the current act.')
    .option('--cap <usd>', 'Override cost cap')
    .option('-y, --yes', 'Skip confirmation prompts', false)
    .option('--ndjson', 'Output in NDJSON format', false)
    .action(async (runId: string, options: RunLaunchOptions) => {
      const mode = outputMode(program, { ndjson: options.ndjson });
      const db = openDb();
      try {
        // Commander hands `--yes` after the subcommand to the program-level flag of the same name.
        const yes = options.yes === true || program.opts().yes === true;
        await launchRun(db, mode, runId, { ...options, yes });
      } catch (err) {
        if (!(err instanceof ServiceError)) {
          emitEvent(mode, 'run_errored', {
            run_id: runId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        fail(mode, err);
      } finally {
        closeDb();
      }
    });
}
