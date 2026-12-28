/** Flags, setup and human output of `runs create`. */

import type { RunSetup } from '../../services/run-setup.js';
import type { createRunRecord } from '../../services/run-estimate.js';
import { escapeControl, formatCostEstimate } from '../format.js';
import { formatCurrency } from '../utils.js';
import { parseRunCountFlag, parseUsdFlag } from '../numeric-flags.js';

export interface CreateOptions {
  nRuns?: string;
  fidelity?: string;
  medium?: string;
  judgeRole?: string;
  evidenceContest?: boolean;
  length?: string;
  axes?: string;
  costCap?: string;
  yes?: boolean;
  ndjson?: boolean;
}

/** The run setup the command's flags describe. */
export function setupFrom(procedureId: string, options: CreateOptions): RunSetup {
  return {
    procedureId,
    nRuns: parseRunCountFlag(options.nRuns ?? '3'),
    profile: {
      fidelity: (options.fidelity ?? 'full') as 'full' | 'compressed',
      medium: (options.medium ?? 'both') as 'written' | 'oral' | 'both',
      judge_role: (options.judgeRole ?? 'referee') as 'referee' | 'active',
      evidence_contest: options.evidenceContest ?? false,
      length: (options.length ?? 'standard') as 'concise' | 'standard' | 'detailed',
    },
    axes: options.axes ? JSON.parse(options.axes) : undefined,
    capUsd: options.costCap !== undefined ? parseUsdFlag('--cost-cap', options.costCap) : undefined,
  };
}

type CreatedRun = ReturnType<typeof createRunRecord>;

/** Human lines after creation: the cost block (unless `--yes`) and the created-run line. */
export function creationLines(run: CreatedRun, yes: boolean): string[] {
  const { estimate } = run;
  const lines: string[] = [];
  if (!yes) {
    lines.push(
      formatCostEstimate(estimate.cost_estimate_usd, run.cost_cap_usd, estimate.breakdown),
      `  Cost per run: ${formatCurrency(estimate.cost_per_run_usd)} | Runs: ${estimate.n_runs}`,
      estimate.priced_model
        ? `  Priced for model: ${escapeControl(estimate.priced_model)}`
        : "  No model selected: priced with rough default rates. Set one with 'lc config set default_model <model>'.",
      "Run configuration created. Use 'runs launch' to start.",
    );
  }
  lines.push(`Run created: ${run.id} [${run.procedure_id}] n=${run.n_runs}`);
  return lines;
}
