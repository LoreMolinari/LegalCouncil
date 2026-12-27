/** `lc runs create <case_id> <procedure_id>` — create a run configuration. */

import type { Command } from 'commander';
import { openDb, closeDb } from '../../db/connection.js';
import { createRunRecord } from '../../services/run-estimate.js';
import { emitEvent, outputMode, printLines } from '../output.js';
import { fail } from '../fail.js';
import { setupFrom, type CreateOptions, creationLines } from './create-report.js';

export function registerRunCreate(runs: Command, program: Command): void {
  runs
    .command('create <case_id> <procedure_id>')
    .description('Create a run configuration')
    .option('--n-runs <n>', 'Number of parallel runs (default: 3)', '3')
    .option('--fidelity <level>', 'Fidelity: full|compressed', 'full')
    .option('--medium <type>', 'Medium: written|oral|both', 'both')
    .option('--judge-role <role>', 'Judge role: referee|active', 'referee')
    .option('--evidence-contest', 'Parties contest evidence', false)
    .option('--length <style>', 'Act length: concise|standard|detailed', 'standard')
    .option('--axes <json>', 'Custom axes JSON (overrides auto-derive)')
    .option('--cost-cap <usd>', 'Hard spend cap in USD')
    .option('--yes', 'Skip cost confirmation prompt', false)
    .option('--ndjson', 'Output in NDJSON format', false)
    .action((caseId: string, procedureId: string, options: CreateOptions) => {
      const mode = outputMode(program, { ndjson: options.ndjson });
      const db = openDb();
      try {
        const run = createRunRecord(db, caseId, setupFrom(procedureId, options));
        printLines(mode, creationLines(run, Boolean(options.yes)));
        emitEvent(mode, 'run_created', {
          run_id: run.id,
          case_id: caseId,
          procedure_id: procedureId,
          n_runs: run.estimate.n_runs,
          cost_estimate_usd: run.estimate.cost_estimate_usd,
          cost_cap_usd: run.cost_cap_usd,
        });
      } catch (err) {
        fail(mode, err);
      } finally {
        closeDb();
      }
    });
}
