/** Output of `runs launch`: the confirmation block, the streamed events and the final report. */

import type Database from 'better-sqlite3';
import {
  assertLaunchDestination,
  currentLaunchDestination,
  startLaunch,
  type LaunchDestination,
} from '../../services/run-launch.js';
import { ServiceError } from '../../services/errors.js';
import { warnLocalhostProxy } from '../localhost-warning.js';
import { capConfirmed, destinationLines } from '../launch-confirm.js';
import { estimatePendingRun } from '../../services/run-estimate.js';
import { resolveLaunchCap } from '../../services/run-setup.js';
import * as runReads from '../../services/run-reads.js';
import { LaunchRegistry } from '../../services/launch-registry.js';
import { readConfig } from '../../services/settings.js';
import type { CostEvent } from '../../types/engine.js';
import { needsDisclaimerShow, showDisclaimer, markDisclaimerShown } from '../disclaimer.js';
import { emitEvent, printLines, type OutputMode } from '../output.js';
import { escapeControl, formatCostEstimate } from '../format.js';
import { formatCurrency } from '../utils.js';
import { parseUsdFlag } from '../numeric-flags.js';

export interface RunLaunchOptions {
  cap?: string;
  yes?: boolean;
  ndjson?: boolean;
}

type RunView = ReturnType<typeof runReads.getRunView>;

/** Forward engine progress events as `phase_start`, `turn_start`, … events. */
type StartOptions = NonNullable<Parameters<typeof startLaunch>[2]>;

function progressForwarder(mode: OutputMode): NonNullable<StartOptions['onProgress']> {
  return (event) =>
    emitEvent(
      mode,
      event.type,
      {
        type: event.type,
        run_id: event.run_id,
        phase_id: event.phase_id,
        turn_act: event.turn_act,
        current_spend: event.current_spend,
        cap: event.cap,
      },
      true,
    );
}

/** Forward cost events as `cost_event`. */
function costForwarder(mode: OutputMode): (event: CostEvent) => void {
  return (event) =>
    emitEvent(
      mode,
      'cost_event',
      {
        timestamp: event.timestamp,
        provider: event.provider,
        model: event.model,
        cost_usd: event.cost_usd,
        input_tokens: event.input_tokens,
        output_tokens: event.output_tokens,
        total_tokens: event.total_tokens,
      },
      true,
    );
}

/** The cost block, destination and warning shown before a launch not pre-confirmed with `--yes`. */
function confirmationLines(
  run: { cost_estimate_usd: number },
  cap: number,
  destination: LaunchDestination,
): string[] {
  return [
    formatCostEstimate(run.cost_estimate_usd, cap, []),
    ...destinationLines(destination),
    `\nWARNING: Estimated cost ${formatCurrency(run.cost_estimate_usd)}. Hard cap: ${formatCurrency(cap)}.`,
    'Once launched, press Ctrl+C to stop.',
  ];
}

/**
 * Show the cost, cap and destination, then ask for the cap. Without a person at a terminal, show
 * them and refuse. Returns the destination confirmed, or null when the user cancelled.
 */
async function confirmLaunch(
  db: Database.Database,
  mode: OutputMode,
  run: RunView,
  cap: number,
): Promise<LaunchDestination | null> {
  const provider = readConfig(db).default_provider.value;
  if (needsDisclaimerShow(provider)) {
    showDisclaimer(provider);
    markDisclaimerShown(provider);
  }
  const destination = currentLaunchDestination(db);
  // Price the provider and model configured now; they may differ from those at creation.
  const estimate = run.status === 'pending' ? estimatePendingRun(db, run.id, cap) : run;
  printLines(mode, confirmationLines(estimate, cap, destination));
  warnLocalhostProxy(destination.baseUrl);
  const interactive = mode === 'human' && process.stdin.isTTY && process.stdout.isTTY;
  if (!interactive) {
    throw new ServiceError(
      'consent_required',
      'runs launch needs a terminal to confirm the cost and destination. Review them above, then launch with --yes.',
    );
  }
  printLines(mode, ['', `To confirm, type the exact cap: ${cap}`]);
  return (await capConfirmed(mode, cap)) ? destination : null;
}

/** The report line for one outcome. The ruling is model output, so it is escaped before the cut. */
export function outcomeLine(sentenza: {
  id: string;
  normalized_outcome: string;
  dispositivo: string;
}): string {
  const dispositivo = escapeControl(sentenza.dispositivo).slice(0, 200);
  return `  ${sentenza.id}: ${sentenza.normalized_outcome} — ${dispositivo}`;
}

/** The closing error line; provider errors can quote untrusted text. */
export function launchErrorLine(message: string): string {
  return `Error: ${escapeControl(message)}`;
}

/** One `sentenza` event and line per outcome of the run. */
function reportOutcomes(mode: OutputMode, db: Database.Database, runId: string): void {
  for (const sentenza of runReads.listOutcomes(db, runId)) {
    emitEvent(
      mode,
      'sentenza',
      {
        run_id: sentenza.id,
        procedure_id: sentenza.procedure_id,
        fatti: sentenza.fatti,
        diritto: sentenza.diritto,
        motivazione: sentenza.motivazione,
        dispositivo: sentenza.dispositivo,
        normalized_outcome: sentenza.normalized_outcome,
        labelled_simulata: true,
        total_spend_usd: sentenza.total_spend_usd,
      },
      true,
    );
    printLines(mode, [outcomeLine(sentenza)]);
  }
}

/** The cap to confirm and launch with. The launch itself refuses a run that is not pending. */
function launchCap(run: RunView, options: RunLaunchOptions): number {
  const requested = options.cap !== undefined ? parseUsdFlag('--cap', options.cap) : undefined;
  if (run.status !== 'pending') return requested ?? run.cost_cap_usd;
  return resolveLaunchCap(run.id, run.cost_cap_usd, requested);
}

/** First Ctrl+C stops at the next turn boundary; a second one exits immediately. */
function stopOnInterrupt(mode: OutputMode, handle: { stop: () => void }): void {
  process.once('SIGINT', () => {
    printLines(mode, ['\nStopping after the current act…']);
    handle.stop();
  });
}

/** The launch flow of `runs launch`: confirmation, streamed events, outcomes and the closing line. */
export async function launchRun(
  db: Database.Database,
  mode: OutputMode,
  runId: string,
  options: RunLaunchOptions,
): Promise<void> {
  // One registry per invocation: this process is the only launch owner the command knows about.
  const registry = new LaunchRegistry();
  const run = runReads.getRunView(db, runId, registry);
  const cap = launchCap(run, options);

  if (!options.yes) {
    const confirmed = await confirmLaunch(db, mode, run, cap);
    if (confirmed === null) {
      process.exitCode = 1;
      return;
    }
    // Settings can change while the prompt waits. Check in the same tick as the launch, which
    // reads them again before its first await.
    assertLaunchDestination(db, confirmed);
  } else {
    warnLocalhostProxy(currentLaunchDestination(db).baseUrl);
  }

  emitEvent(mode, 'run_started', {
    run_id: runId,
    case_id: run.case_id,
    procedure_id: run.procedure_id,
    cost_cap_usd: cap,
  });

  const handle = await startLaunch(db, runId, {
    registry,
    capUsd: cap,
    onProgress: progressForwarder(mode),
    onCost: costForwarder(mode),
  });

  stopOnInterrupt(mode, handle);

  printLines(mode, [`\nLaunching run ${runId}…`]);
  const outcome = await handle.done;
  reportOutcomes(mode, db, runId);

  printLines(mode, [
    `\nRun ${runId} ${outcome.status}. Estimated total spend: ${formatCurrency(outcome.total_spend_usd)} (an estimate from the price table, not a provider charge)`,
  ]);
  if (outcome.error_message) console.error(launchErrorLine(outcome.error_message));

  emitEvent(mode, 'run_completed', {
    run_id: runId,
    status: outcome.status,
    total_runs: outcome.outcome_count,
    total_spend_usd: outcome.total_spend_usd,
  });
  if (outcome.status === 'errored') process.exitCode = 1;
}
