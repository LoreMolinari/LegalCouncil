/** `lc runs release <run_id>`: free the reservation of a run whose processes have ended. */

import type Database from 'better-sqlite3';
import type { Command } from 'commander';
import { openDb, closeDb } from '../../db/connection.js';
import { ServiceError } from '../../services/errors.js';
import { LaunchRegistry } from '../../services/launch-registry.js';
import { previewRunRelease, releaseRun } from '../../services/run-release.js';
import { fail } from '../fail.js';
import { escapeControl } from '../format.js';
import { promptLine } from '../launch-confirm.js';
import { outputMode, printLines, type OutputMode } from '../output.js';
import { formatCurrency } from '../utils.js';

type Amounts = ReturnType<typeof previewRunRelease>;

function summaryLines(runId: string, amounts: Amounts): string[] {
  return [
    `Run:             ${escapeControl(runId)}`,
    `Cost cap:        ${formatCurrency(amounts.capUsd)}`,
    `Recorded spend:  ${formatCurrency(amounts.recordedSpendUsd)}`,
    `Added as spent:  ${formatCurrency(amounts.conservativeChargeUsd)} (not reported by the provider)`,
    '',
    'WARNING: the provider may still bill calls that were already sent. Releasing does not cancel them.',
    'The run ends as errored and counts its full cap as spent. It cannot be resumed, and this cannot be undone.',
  ];
}

async function release(db: Database.Database, mode: OutputMode, runId: string): Promise<void> {
  const registry = new LaunchRegistry();
  printLines(mode, summaryLines(runId, previewRunRelease(db, runId, registry)));
  if (mode !== 'human' || !process.stdin.isTTY || !process.stdout.isTTY) {
    throw new ServiceError(
      'consent_required',
      'runs release needs a terminal, where you type the run ID to confirm. --yes does not skip this.',
    );
  }
  printLines(mode, ['', `To confirm, type the run ID: ${escapeControl(runId)}`]);
  const typed = await promptLine('Run ID: ');
  if (typed !== runId) {
    printLines(mode, [
      `${typed === null ? 'No answer' : 'Input did not match'}. Nothing was released.`,
    ]);
    process.exitCode = 1;
    return;
  }
  const amounts = releaseRun(db, runId, registry);
  const counted = amounts.recordedSpendUsd + amounts.conservativeChargeUsd;
  printLines(mode, [
    `Released. The run is errored and counts ${formatCurrency(counted)} as spent.`,
  ]);
}

export function registerRunRelease(runs: Command, program: Command): void {
  runs
    .command('release <run_id>')
    .description(
      'Release the budget of a run whose process has ended, counting its full cap as spent. Always asks you to type the run ID',
    )
    .action(async (runId: string) => {
      const mode = outputMode(program);
      const db = openDb();
      try {
        await release(db, mode, runId);
      } catch (err) {
        fail(mode, err);
      } finally {
        closeDb();
      }
    });
}
