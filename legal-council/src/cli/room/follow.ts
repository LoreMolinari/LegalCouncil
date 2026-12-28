/**
 * The `lc room` following protocol: drain the live transcript cursor, dedup by id,
 * render entries (human) or emit them (ndjson), and observe the run's terminal status.
 *
 * The polling loop and rendering are separated so both the `attach` and `start`
 * commands share one follower.
 */

import {
  ApiError,
  getRun,
  getTranscriptSince,
  ServerUnverifiedError,
  type TranscriptEntry,
} from './http.js';
import { emitEvent, printLines, type OutputMode } from '../output.js';
import { escapeControl } from '../format.js';

const PAGE = 200;
const FAST_MS = 1500;
const IDLE_MS = 5000;
const IDLE_AFTER_MS = 30_000;
const ERROR_BACKOFF_MS = [5000, 10000, 20000, 30000];

export interface FollowOptions {
  mode: OutputMode;
  subRunId?: string;
  /** Set to stop following and return 130 (detach) at the next poll. */
  detachRequested?: { value: boolean };
}

/** Mutable state threaded through the polling loop. */
interface FollowState {
  after: number;
  lastNewAt: number;
  errors: number;
  seen: Set<string>;
  observed: Map<string, string>;
}

/** What one follow is watching and how it reports. */
interface FollowTarget {
  baseUrl: string;
  runId: string;
  token: string;
  options: FollowOptions;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Emit one transcript entry as an ndjson event (ndjson mode only). */
function emitEntry(mode: OutputMode, entry: TranscriptEntry): void {
  emitEvent(
    mode,
    'transcript_entry',
    {
      id: entry.id,
      run_id: entry.run_id,
      sequence: entry.sequence,
      actor: entry.actor,
      act_type: entry.act_type,
      content: entry.content,
      is_ai_generated: entry.is_ai_generated,
      phase_id: entry.phase_id,
      turn_act: entry.turn_act,
      timestamp: entry.timestamp,
      seat: entry.seat,
    },
    entry.is_ai_generated,
  );
}

/** Print a run-phase header line when the sub-run's phase changes (human mode). */
function maybePrintPhaseHeader(
  mode: OutputMode,
  observed: Map<string, string>,
  entry: TranscriptEntry,
): void {
  const subRun = entry.run_id;
  const phaseId = entry.phase_id;
  if (!observed.has(subRun) || observed.get(subRun) !== phaseId) {
    observed.set(subRun, phaseId);
    printLines(mode, [`── ${escapeControl(subRun)}: ${escapeControl(phaseId)} ──`]);
  }
}

/** Render one transcript entry as human lines (human mode). Split first, then escape. */
function printEntryHuman(mode: OutputMode, entry: TranscriptEntry): void {
  const seat = escapeControl(entry.seat ?? entry.actor);
  const actType = escapeControl(entry.act_type);
  const turnAct = escapeControl(entry.turn_act);
  const subRun = escapeControl(entry.run_id);
  printLines(mode, [`${subRun} · ${seat} · ${actType} · ${turnAct}`]);
  const contentLines = entry.content.split('\n');
  for (const line of contentLines) {
    const escaped = escapeControl(line);
    printLines(mode, [escaped.length === 0 ? '' : `  ${escaped}`]);
  }
}

const TERMINAL = new Set(['completed', 'stopped_at_cap', 'stopped', 'errored']);

/** Return the run's status when it is terminal, else null. */
async function terminalStatus(
  baseUrl: string,
  runId: string,
  token: string,
): Promise<string | null> {
  try {
    const { run } = await getRun(baseUrl, runId, token);
    if (TERMINAL.has(run.status)) return run.status;
  } catch (err) {
    // A refused status read is transient; connection and proof failures go to the poll.
    if (!(err instanceof ApiError)) throw err;
  }
  return null;
}

/**
 * Classify a poll error: return an exit code for auth/missing or a listener that cannot prove
 * the token (the server restarted and another program took the port), else -1 to retry.
 */
function classifyError(err: unknown, mode: OutputMode): number {
  if (err instanceof ServerUnverifiedError) {
    printLines(mode, [`Error: ${err.message} Stopped following.`]);
    emitEvent(mode, 'cli_error', { error: err.message, kind: 'server_unverified' });
    return 1;
  }
  if (err instanceof ApiError) {
    if (err.status === 401 || err.status === 403) {
      printLines(mode, ['Error: authentication failed. Check your API token.']);
      emitEvent(mode, 'cli_error', { error: 'Authentication failed.', kind: 'auth' });
      return 1;
    }
    if (err.status === 404) {
      printLines(mode, ['Error: run not found.']);
      emitEvent(mode, 'cli_error', { error: 'Run not found.', kind: 'missing' });
      return 1;
    }
  }
  return -1;
}

/** Wait out the backoff for the current run of consecutive errors. */
async function backOff(state: FollowState, mode: OutputMode): Promise<void> {
  state.errors += 1;
  const delay = ERROR_BACKOFF_MS[Math.min(state.errors, ERROR_BACKOFF_MS.length) - 1];
  printLines(mode, [`Connection error, retrying in ${delay / 1000}s...`]);
  await sleep(delay);
}

/** Render a page of new entries, skipping ones already seen or outside the sub-run filter. */
function renderEntries(
  entries: TranscriptEntry[],
  state: FollowState,
  options: FollowOptions,
): void {
  const { mode, subRunId } = options;
  for (const entry of entries) {
    if (state.seen.has(entry.id)) continue;
    state.seen.add(entry.id);
    if (subRunId && entry.run_id !== subRunId) continue;
    if (mode === 'human') maybePrintPhaseHeader(mode, state.observed, entry);
    if (mode === 'human') printEntryHuman(mode, entry);
    emitEntry(mode, entry);
    state.lastNewAt = Date.now();
  }
}

/** Read one transcript page and render its new entries. Returns how many rows it held. */
async function readPage(target: FollowTarget, state: FollowState): Promise<number> {
  const { baseUrl, runId, token, options } = target;
  const feed = await getTranscriptSince(baseUrl, runId, state.after, PAGE, token);
  state.after = feed.next_after;
  renderEntries(feed.entries, state, options);
  return feed.entries.length;
}

/**
 * One poll cycle: read a transcript page, render the new entries, check the run's
 * terminal status. Returns an exit code >= 0 when the follow is over, else -1.
 */
async function pollOnce(target: FollowTarget, state: FollowState): Promise<number> {
  const { baseUrl, runId, token, options } = target;
  const { mode } = options;
  try {
    await readPage(target, state);

    const status = await terminalStatus(baseUrl, runId, token);
    if (status !== null) {
      // Rows past the first page, or written before the status read, still belong to the run.
      while ((await readPage(target, state)) >= PAGE);
      emitEvent(mode, 'final_status', { run_id: runId, status });
      return status === 'errored' ? 1 : 0;
    }

    const delay = Date.now() - state.lastNewAt >= IDLE_AFTER_MS ? IDLE_MS : FAST_MS;
    state.errors = 0;
    await sleep(delay);
    return -1;
  } catch (err) {
    const code = classifyError(err, mode);
    if (code >= 0) return code;
    await backOff(state, mode);
    return -1;
  }
}

/**
 * Follow a parent run to a terminal status, draining the transcript as it goes. `baseUrl` must be
 * the address verifyServer pinned. Returns the exit code: 0 for completion/replay, 1 for error,
 * 130 for detach.
 */
export async function followRun(
  baseUrl: string,
  runId: string,
  token: string,
  options: FollowOptions,
): Promise<number> {
  const target: FollowTarget = { baseUrl, runId, token, options };
  const state: FollowState = {
    after: 0,
    lastNewAt: Date.now(),
    errors: 0,
    seen: new Set<string>(),
    observed: new Map<string, string>(),
  };
  for (;;) {
    if (options.detachRequested?.value) return 130;
    const code = await pollOnce(target, state);
    if (code >= 0) return code;
  }
}
