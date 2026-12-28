/**
 * `lc room attach` — follow an existing parent courtroom run.
 *
 * Registers the command and wires the attach action. Rendering and polling live in
 * `follow.ts`; only the attach-specific setup (server check, run pre-flight, controls)
 * lives here.
 */

import type { Command } from 'commander';
import process from 'node:process';
import type { OutputMode } from '../output.js';
import { emitEvent, flushNdjson, outputMode, printLines } from '../output.js';
import { escapeControl } from '../format.js';
import { fail } from '../fail.js';
import {
  DEFAULT_API_HOST,
  DEFAULT_API_PORT,
  getRun,
  readToken,
  resolveApiBaseUrl,
  stopRun,
  verifyServer,
  type RunView,
} from './http.js';
import { followRun } from './follow.js';

interface AttachOpts {
  subRun?: string;
  api: string;
  ndjson?: boolean;
}

/**
 * Interactive stop: read a single keystroke from stdin. Raw mode turns Ctrl+C into byte 0x03
 * instead of SIGINT, so it is reported as 'ctrl-c'.
 */
function readKeystroke(): Promise<'s' | 'ctrl-c' | null> {
  return new Promise((resolve) => {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.once('data', (buf: Buffer) => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      if (buf[0] === 0x73) resolve('s');
      else if (buf[0] === 0x03) resolve('ctrl-c');
      else resolve(null);
    });
  });
}

/** Read the token and confirm the server holds it. Returns it and the verified base URL. */
async function verifiedToken(
  baseUrl: string,
  mode: OutputMode,
): Promise<{ token: string; baseUrl: string }> {
  try {
    const token = readToken();
    return { token, baseUrl: await verifyServer(baseUrl, token) };
  } catch (err) {
    return fail(mode, err);
  }
}

/** Fail when the requested sub-run is not one of this parent's sub-runs. */
function validateSubRun(run: RunView, runId: string, subRun: string, mode: OutputMode): void {
  const parentSubRuns = Array.from({ length: run.n_runs }, (_, i) => `${runId}-${i + 1}`);
  if (!parentSubRuns.includes(subRun)) {
    fail(
      mode,
      new Error(
        `Sub-run "${subRun}" is not a sub-run of this parent run (expected one of: ${parentSubRuns.join(', ')})`,
      ),
    );
  }
}

/** Load the run, validate the sub-run filter, print the status block and the ownership event. */
async function loadRunForAttach(
  baseUrl: string,
  runId: string,
  token: string,
  opts: AttachOpts,
  mode: OutputMode,
  isTTY: boolean,
): Promise<RunView> {
  let run: RunView;
  try {
    ({ run } = await getRun(baseUrl, runId, token));
  } catch (err) {
    fail(mode, err);
  }

  if (opts.subRun) validateSubRun(run, runId, opts.subRun, mode);

  printLines(mode, [
    `Status: ${escapeControl(run.status)}`,
    `Sub-runs: ${run.n_runs}`,
    `Spend so far: $${run.spend_usd.toFixed(2)}`,
    `Cap: $${run.cost_cap_usd.toFixed(2)}`,
  ]);
  if (isTTY) {
    printLines(mode, [
      '',
      'Controls:',
      '  Ctrl+C — detach without stopping the run (exit 130)',
      '  s — request a stop (if this process owns the run)',
      '  The controls apply to the whole parent run (all sub-runs).',
    ]);
    if (!run.active_in_this_process) {
      printLines(mode, [
        '',
        'This run is not owned by this process. It cannot be stopped from here.',
      ]);
    }
  }
  if (run.active_in_this_process) {
    emitEvent(mode, 'room_owned', { run_id: runId });
  } else {
    emitEvent(mode, 'room_foreign', { run_id: runId });
  }

  return run;
}

/** Wire Ctrl+C detach and the interactive stop keystroke loop. */
function setupStopHandlers(
  baseUrl: string,
  runId: string,
  token: string,
  mode: OutputMode,
  isNDJSON: boolean,
  interactive: boolean,
): { detachRequested: { value: boolean }; handleCtrlC: () => void } {
  const detachRequested = { value: false };
  const handleCtrlC = () => {
    detachRequested.value = true;
    printLines(mode, ['', 'Detaching without stopping the run (exit 130).']);
    emitEvent(mode, 'stream_ended', { run_id: runId });
    if (isNDJSON) flushNdjson();
    process.exit(130);
  };
  process.on('SIGINT', handleCtrlC);

  if (interactive) {
    let stopRequested = false;
    void (async () => {
      for (;;) {
        if (detachRequested.value) return;
        const key = await readKeystroke();
        if (key === 'ctrl-c') handleCtrlC();
        if (key === 's' && !stopRequested) {
          stopRequested = true;
          try {
            await stopRun(baseUrl, runId, token);
            emitEvent(mode, 'stop_requested', { run_id: runId });
            printLines(mode, ['Stop requested. Waiting for terminal status...']);
          } catch {
            stopRequested = false;
            printLines(mode, ['Failed to request stop.']);
          }
        }
      }
    })();
  }

  return { detachRequested, handleCtrlC };
}

async function attachAction(runId: string, opts: AttachOpts, program: Command): Promise<void> {
  const mode = outputMode(program, { ndjson: opts.ndjson });
  const isNDJSON = mode === 'ndjson';
  const isTTY = !isNDJSON && Boolean(process.stdout.isTTY) && Boolean(process.stdin.isTTY);

  let baseUrl: string;
  try {
    baseUrl = resolveApiBaseUrl(opts.api);
  } catch (err) {
    fail(mode, err);
  }
  const verified = await verifiedToken(baseUrl, mode);
  const token = verified.token;
  baseUrl = verified.baseUrl;

  emitEvent(mode, 'attach_started', { run_id: runId });
  printLines(mode, [`Attaching to run ${runId}...`]);

  const run = await loadRunForAttach(baseUrl, runId, token, opts, mode, isTTY);
  // The stop keystroke needs raw mode, which only a terminal stdin offers.
  const interactive = isTTY && run.active_in_this_process;
  const { detachRequested, handleCtrlC } = setupStopHandlers(
    baseUrl,
    runId,
    token,
    mode,
    isNDJSON,
    interactive,
  );

  const exitCode = await followRun(baseUrl, runId, token, {
    mode,
    subRunId: opts.subRun,
    detachRequested,
  });

  process.off('SIGINT', handleCtrlC);
  if (isNDJSON) {
    emitEvent(mode, 'stream_ended', { run_id: runId });
    flushNdjson();
  } else if (exitCode !== 0) {
    printLines(mode, ['Run ended with error.']);
  }
  process.exit(exitCode);
}

/** Register the `lc room attach` command. */
export function registerAttach(room: Command, program: Command): void {
  room
    .command('attach <runId>')
    .description('Follow an existing parent run')
    .option('--sub-run <subRunId>', 'Follow only one sub-run of the parent')
    .option(
      '--api <address>',
      'Loopback address of the server (host:port, IPv6 as [::1]:port)',
      `${DEFAULT_API_HOST}:${DEFAULT_API_PORT}`,
    )
    .option('--ndjson', 'Output events in NDJSON format')
    .action((runId: string, opts: AttachOpts) => attachAction(runId, opts, program));
}
