/**
 * `lc room start` — create and launch a parent courtroom run with cost confirmation,
 * then follow it just like `attach`.
 *
 * Launching requires an interactive terminal: the user must type the exact cap to
 * confirm the spend. Rendering and polling live in `follow.ts`.
 */

import type { Command } from 'commander';
import process from 'node:process';
import readline from 'node:readline';
import type { OutputMode } from '../output.js';
import { emitEvent, flushNdjson, outputMode, printLines } from '../output.js';
import { fail } from '../fail.js';
import { DEFAULT_RUN_COUNT } from '../../run-defaults.js';
import {
  createRun,
  DEFAULT_API_HOST,
  DEFAULT_API_PORT,
  estimateRun,
  getCase,
  getEngineSettings,
  launchRun,
  listProcedures,
  readToken,
  resolveApiBaseUrl,
  stopRun,
  verifyServer,
  type CostEstimate,
  type RunView,
} from './http.js';
import { followRun } from './follow.js';
import { escapeControl } from '../format.js';
import { isPlainDecimal, parseRunCountFlag, parseUsdFlag } from '../numeric-flags.js';
import { launchDestinationFor, type LaunchDestination } from '../../services/run-launch.js';

interface StartOpts {
  procedure: string;
  nRuns: string;
  costCap?: string;
  api: string;
  ndjson?: boolean;
}

/**
 * Parse `--api`, read the token and confirm the server holds it. Returns the token and the
 * verified base URL.
 */
async function verifiedToken(
  api: string,
  mode: OutputMode,
): Promise<{ token: string; baseUrl: string }> {
  try {
    const baseUrl = resolveApiBaseUrl(api);
    const token = readToken();
    return { token, baseUrl: await verifyServer(baseUrl, token) };
  } catch (err) {
    return fail(mode, err);
  }
}

/** Confirm the case's dossier is finalized and the procedure exists. */
async function preflightCase(
  baseUrl: string,
  caseId: string,
  procedure: string,
  token: string,
  mode: OutputMode,
): Promise<void> {
  try {
    const { case: c } = await getCase(baseUrl, caseId, token);
    if (!c.dossier_finalized) {
      fail(
        mode,
        new Error(
          `Case "${caseId}" does not have a finalized dossier. Finalize it before launching a run.`,
        ),
      );
    }
  } catch (err) {
    fail(mode, err);
  }
  try {
    const { procedures } = await listProcedures(baseUrl, token);
    if (!procedures.find((p) => p.id === procedure)) {
      fail(mode, new Error(`Unknown procedure: "${procedure}".`));
    }
  } catch (err) {
    fail(mode, err);
  }
}

/** Prompt for the cap. Resolves null when stdin closes or Ctrl+C arrives before an answer. */
function promptCap(): Promise<string | null> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    rl.on('close', () => {
      if (!answered) resolve(null);
    });
    rl.on('SIGINT', () => rl.close());
    rl.question('Cap: ', (answer) => {
      answered = true;
      rl.close();
      resolve(answer.trim());
    });
  });
}

/** Read the typed cap from stdin and compare it, as an amount, to the expected cap. */
async function readConfirmedCap(mode: OutputMode, expectedCap: number): Promise<void> {
  const typedCap = await promptCap();
  // Compare amounts, not strings: the summary shows the cap with two decimals.
  if (typedCap === null || !isPlainDecimal(typedCap) || Number(typedCap) !== expectedCap) {
    printLines(mode, [
      typedCap === null ? 'No answer. Launch cancelled.' : 'Input did not match. Launch cancelled.',
    ]);
    process.exit(1);
  }
}

/**
 * Estimate the run and print the interactive confirmation summary. Returns the estimate, the cap
 * the user typed, and the destination shown, which the launch sends back so the server refuses a
 * changed one.
 */
async function confirmLaunch(
  baseUrl: string,
  caseId: string,
  opts: StartOpts,
  nRuns: number,
  token: string,
  mode: OutputMode,
): Promise<{ estimate: CostEstimate; destination: LaunchDestination; cap: number }> {
  let estimate: CostEstimate;
  let destination: LaunchDestination;
  try {
    destination = launchDestinationFor(await getEngineSettings(baseUrl, token));
    const body: Record<string, unknown> = {
      procedure_id: opts.procedure,
      n_runs: nRuns,
    };
    if (opts.costCap !== undefined) body.cost_cap_usd = parseUsdFlag('--cost-cap', opts.costCap);
    ({ estimate } = await estimateRun(baseUrl, caseId, body, token));
  } catch (err) {
    fail(mode, err);
  }

  printLines(mode, [
    '',
    '=== Room Launch Summary ===',
    `Case:          ${caseId}`,
    `Procedure:     ${opts.procedure}`,
    `Sub-runs:      ${estimate.n_runs}`,
    `Est. cost:     $${estimate.cost_estimate_usd.toFixed(2)}`,
    `Per run:       $${estimate.cost_per_run_usd.toFixed(2)}`,
    `Suggested cap: $${estimate.suggested_cap_usd.toFixed(2)}`,
    `Your cap:      ${opts.costCap !== undefined ? `$${opts.costCap}` : `$${estimate.suggested_cap_usd.toFixed(2)}`}`,
    `Provider:      ${escapeControl(destination.provider)}`,
    `Model:         ${escapeControl(destination.model)}`,
    `Endpoint:      ${escapeControl(destination.baseUrl || '(none, offline mock)')}`,
    '',
    'Budgets and spend are estimates, not reconciled provider charges.',
    'Every outcome is a simulation. It is not a court decision and has no legal effect.',
    '',
    `To confirm, type the exact cap: ${opts.costCap ?? estimate.suggested_cap_usd.toFixed(2)}`,
    '=========================',
    '',
  ]);

  const shownCap = opts.costCap ?? estimate.suggested_cap_usd.toFixed(2);
  await readConfirmedCap(mode, Number(shownCap));
  return { estimate, destination, cap: Number(shownCap) };
}

/** Create the pending run record and emit `run_created`. Returns the created run. */
async function createRunForLaunch(
  baseUrl: string,
  caseId: string,
  opts: StartOpts,
  nRuns: number,
  cap: number,
  estimate: CostEstimate,
  token: string,
  mode: OutputMode,
): Promise<RunView> {
  let createdRun: RunView;
  try {
    const body: Record<string, unknown> = {
      procedure_id: opts.procedure,
      n_runs: nRuns,
      cost_cap_usd: cap,
      confirm_cost: true,
    };
    ({ run: createdRun } = await createRun(baseUrl, caseId, body, token));
    printLines(mode, [`Run created: ${createdRun.id} (${createdRun.status})`]);
    emitEvent(mode, 'run_created', {
      run_id: createdRun.id,
      case_id: caseId,
      procedure_id: opts.procedure,
      n_runs: nRuns,
      cost_estimate_usd: estimate.cost_estimate_usd,
      cost_cap_usd: createdRun.cost_cap_usd,
    });
  } catch (err) {
    fail(mode, err);
  }
  return createdRun;
}

/** Launch the pending run and emit `run_started`. Returns the launched run. */
async function launchCreatedRun(
  baseUrl: string,
  createdRun: RunView,
  caseId: string,
  procedure: string,
  confirmed: { cap: number; destination: LaunchDestination },
  token: string,
  mode: OutputMode,
  isNDJSON: boolean,
): Promise<RunView> {
  try {
    ({ run: createdRun } = await launchRun(
      baseUrl,
      createdRun.id,
      token,
      confirmed.cap,
      confirmed.destination,
    ));
    printLines(mode, [`Run launched: ${createdRun.id}`]);
    emitEvent(mode, 'run_started', {
      run_id: createdRun.id,
      case_id: caseId,
      procedure_id: procedure,
      cost_cap_usd: createdRun.cost_cap_usd,
    });
  } catch {
    printLines(mode, [
      `Launch failed, but a pending record exists: ${createdRun.id}`,
      `Status: ${createdRun.status}. Check it with \`lc room attach ${createdRun.id}\`.`,
    ]);
    emitEvent(mode, 'cli_error', {
      error: `Launch failed for run ${createdRun.id}.`,
      kind: 'launch_failed',
    });
    if (isNDJSON) flushNdjson();
    process.exit(1);
  }
  return createdRun;
}

/**
 * Wire Ctrl+C: the first press requests a graceful stop and keeps watching to the terminal
 * status; the second detaches immediately.
 */
export function setupStartCtrlC(
  baseUrl: string,
  runId: string,
  token: string,
  mode: OutputMode,
): { detachRequested: { value: boolean }; handleCtrlC: () => Promise<void> } {
  const isNDJSON = mode === 'ndjson';
  const detachRequested = { value: false };
  let stopRequested = false;
  const handleCtrlC = async () => {
    if (stopRequested) {
      detachRequested.value = true;
      printLines(mode, ['Second Ctrl+C: detaching immediately (exit 130).']);
      emitEvent(mode, 'stream_ended', { run_id: runId });
      if (isNDJSON) flushNdjson();
      process.exit(130);
    }
    stopRequested = true;
    printLines(mode, [
      'First Ctrl+C: requesting graceful stop and watching through final catch-up...',
    ]);
    try {
      await stopRun(baseUrl, runId, token);
      emitEvent(mode, 'stop_requested', { run_id: runId });
    } catch (err) {
      const reason = escapeControl(err instanceof Error ? err.message : String(err));
      printLines(mode, [`Could not request stop (${reason}). Execution may continue.`]);
    }
  };
  process.on('SIGINT', handleCtrlC);
  return { detachRequested, handleCtrlC };
}

/** Follow the launched run to its terminal status, then exit. */
async function followAndFinish(
  baseUrl: string,
  runId: string,
  token: string,
  mode: OutputMode,
  isNDJSON: boolean,
): Promise<never> {
  const { detachRequested, handleCtrlC } = setupStartCtrlC(baseUrl, runId, token, mode);

  const exitCode = await followRun(baseUrl, runId, token, { mode, detachRequested });
  process.off('SIGINT', handleCtrlC);

  if (isNDJSON) {
    emitEvent(mode, 'stream_ended', { run_id: runId });
    flushNdjson();
  }
  process.exit(exitCode);
}

async function startAction(caseId: string, opts: StartOpts, program: Command): Promise<void> {
  const mode = outputMode(program, { ndjson: opts.ndjson });
  const isNDJSON = mode === 'ndjson';
  const isTTY = !isNDJSON && Boolean(process.stdout.isTTY) && Boolean(process.stdin.isTTY);

  if (!isTTY) {
    fail(
      mode,
      new Error(
        'Room start requires an interactive terminal for cost confirmation. It cannot be run with --yes, --ndjson, or piped input.',
      ),
    );
  }

  const { token, baseUrl } = await verifiedToken(opts.api, mode);

  let nRuns = 0;
  try {
    nRuns = parseRunCountFlag(opts.nRuns);
    if (opts.costCap !== undefined) parseUsdFlag('--cost-cap', opts.costCap);
  } catch (err) {
    fail(mode, err);
  }
  if (nRuns < 1 || nRuns > 10) {
    fail(mode, new Error(`--n-runs must be between 1 and 10 (got ${opts.nRuns}).`));
  }

  await preflightCase(baseUrl, caseId, opts.procedure, token, mode);

  const { estimate, destination, cap } = await confirmLaunch(
    baseUrl,
    caseId,
    opts,
    nRuns,
    token,
    mode,
  );
  const createdRun = await createRunForLaunch(
    baseUrl,
    caseId,
    opts,
    nRuns,
    cap,
    estimate,
    token,
    mode,
  );
  const launchedRun = await launchCreatedRun(
    baseUrl,
    createdRun,
    caseId,
    opts.procedure,
    { cap, destination },
    token,
    mode,
    isNDJSON,
  );

  await followAndFinish(baseUrl, launchedRun.id, token, mode, isNDJSON);
}

/** Register the `lc room start` command. */
export function registerStart(room: Command, program: Command): void {
  room
    .command('start')
    .description('Create and launch a run with cost confirmation, then follow it')
    .argument('<caseId>', 'Case id to launch from')
    .requiredOption('--procedure <procedureId>', 'Procedure id to use')
    .option('--n-runs <n>', 'Number of simulated sub-runs', String(DEFAULT_RUN_COUNT))
    .option('--cost-cap <usd>', 'Custom cost cap in USD')
    .option(
      '--api <address>',
      'Loopback address of the server (host:port, IPv6 as [::1]:port)',
      `${DEFAULT_API_HOST}:${DEFAULT_API_PORT}`,
    )
    .option('--ndjson', 'Output events in NDJSON format')
    .action((caseId: string, opts: StartOpts) => startAction(caseId, opts, program));
}
