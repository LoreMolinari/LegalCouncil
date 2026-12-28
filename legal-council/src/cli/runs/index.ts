/**
 * `lc runs` — run lifecycle commands. One module per command; this file only registers them.
 */

import type { Command } from 'commander';
import { registerRunCompare } from './compare.js';
import { registerRunCreate } from './create.js';
import { registerRunExport } from './export.js';
import { registerRunLaunch } from './launch.js';
import { registerRunRelease } from './release.js';
import { registerRunResults } from './results.js';
import { registerRunStatus } from './status.js';

export function registerRunsCommands(program: Command): void {
  const runs = program.command('runs');
  runs.description('Manage simulation runs');
  registerRunCreate(runs, program);
  registerRunLaunch(runs, program);
  registerRunStatus(runs, program);
  registerRunResults(runs, program);
  registerRunExport(runs, program);
  registerRunCompare(runs, program);
  registerRunRelease(runs, program);
}
