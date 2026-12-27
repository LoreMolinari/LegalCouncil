import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { api, isTerminalRunStatus, type RunView, type Seat, type TranscriptEntry } from '@/lib/api';
import { ApiError } from '@/lib/api-error';
import { useStore } from '@/lib/store';

const FAST_MS = 1500;
const IDLE_MS = 5000;
/** Without new entries for this long, polling slows from FAST_MS to IDLE_MS. */
const IDLE_AFTER_MS = 30_000;
const ERROR_BACKOFF_MS = [5000, 10_000, 20_000, 30_000];
/** Consecutive failures from which the state reads "disconnected" rather than "stale". */
const DISCONNECTED_AFTER = 3;
const PAGE = 200;
/** Display limit: entries kept per sub-run, and in the flat write-order tail. */
export const KEEP = 200;

/**
 * - connecting: nothing loaded yet.
 * - live: the last tick succeeded.
 * - stale: a tick failed; the data shown is the last good one and a retry is scheduled.
 * - disconnected: several ticks in a row failed; still retrying with backoff.
 * - error: retries stopped; see `errorKind`.
 */
export type ConnectionState = 'connecting' | 'live' | 'stale' | 'disconnected' | 'error';
/** auth: set a token or reconnect. missing: the run does not exist. Both stop automatic retries. */
type PollErrorKind = 'auth' | 'missing';

interface RunPollState {
  run: RunView | null;
  /** Flat write-order tail of the last KEEP entries across all sub-runs (run detail's transcript). */
  entries: TranscriptEntry[];
  /** Retained entries per sub-run id (the entry's run id), write order, at most KEEP each. */
  entriesBySubRun: Record<string, TranscriptEntry[]>;
  /** Parent-level seats from the run view; empty until the backend sends them. */
  seats: Seat[];
  /** Transcript entries the run has written so far (the server count, not the kept tail). */
  total: number;
  lastUpdated: Date | null;
  loadError: unknown;
  connection: ConnectionState;
  /** Set with connection "error". */
  errorKind: PollErrorKind | null;
  /** The run is terminal but its final entries could not be read yet. Never show it as complete. */
  incompleteFinalRead: boolean;
}

const EMPTY: RunPollState = {
  run: null,
  entries: [],
  entriesBySubRun: {},
  seats: [],
  total: 0,
  lastUpdated: null,
  loadError: null,
  connection: 'connecting',
  errorKind: null,
  incompleteFinalRead: false,
};

function classify(err: unknown): PollErrorKind | null {
  if (!(err instanceof ApiError)) return null;
  if (err.kind === 'token_missing') return 'auth';
  if (err.kind !== 'http') return null;
  if (err.status === 401 || err.status === 403) return 'auth';
  if (err.status === 404) return 'missing';
  return null;
}

/**
 * One poller per run id, shared by every component that watches it. Each poller keeps its own
 * transcript cursor, so two subscribers cost one getRun and one transcript read per tick.
 */
interface Poller {
  snapshot: RunPollState;
  listeners: Set<() => void>;
  /** True from start until the run is terminal, polling failed for good, or the last subscriber leaves. */
  running: boolean;
  /** Invalidates an in-flight read when a mutation supplies a newer run. */
  generation: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Server cursor (`next_after`), advanced only after a tick's entries are retained. */
  after: number;
  flat: TranscriptEntry[];
  bySubRun: Record<string, TranscriptEntry[]>;
  seen: Set<string>;
  /** Last time new entries arrived (or the poller attached). */
  lastNewAt: number;
  failures: number;
  /** A terminal status was observed; set so a failed final read can be reported as incomplete. */
  sawTerminal: boolean;
}

const pollers = new Map<string, Poller>();

useStore.subscribe((state, previous) => {
  if (state.apiToken === previous.apiToken) return;
  for (const [runId, poller] of pollers) {
    if (poller.timer) clearTimeout(poller.timer);
    poller.timer = undefined;
    poller.generation += 1;
    poller.running = false;
    poller.after = 0;
    poller.flat = [];
    poller.bySubRun = {};
    poller.seen.clear();
    poller.lastNewAt = Date.now();
    poller.failures = 0;
    poller.sawTerminal = false;
    publish(poller, EMPTY);
    if (poller.listeners.size > 0) join(runId);
  }
});

function publish(poller: Poller, patch: Partial<RunPollState>) {
  poller.snapshot = { ...poller.snapshot, ...patch };
  for (const listener of poller.listeners) listener();
}

/** Tolerates a server that predates `seats`. */
const seatsOf = (run: RunView): Seat[] => run.seats ?? [];

/**
 * One tick: read run status, drain every transcript page from the cursor, refresh run metadata
 * when entries arrived (and finally on a terminal run), then retain and publish together. Nothing
 * is committed (cursor included) unless the whole tick succeeds, so a failed refresh re-reads the
 * same entries next time.
 */
async function readAll(runId: string, poller: Poller, alive: () => boolean) {
  let current = await api.getRun(runId);
  if (!alive()) return null;
  if (isTerminalRunStatus(current.status)) poller.sawTerminal = true;
  let after = poller.after;
  let total = poller.snapshot.total;
  const fresh: TranscriptEntry[] = [];
  const ids = new Set<string>();
  for (;;) {
    for (;;) {
      const page = await api.getTranscriptSince(runId, after, PAGE);
      if (!alive()) return null;
      after = page.next_after;
      total = page.total;
      for (const e of page.entries) {
        if (poller.seen.has(e.id) || ids.has(e.id)) continue;
        ids.add(e.id);
        fresh.push(e);
      }
      if (page.entries.length < PAGE) break;
    }
    const terminal = isTerminalRunStatus(current.status);
    if (fresh.length === 0 && !terminal) break;
    const refreshed = await api.getRun(runId);
    if (!alive()) return null;
    const becameTerminal = !terminal && isTerminalRunStatus(refreshed.status);
    current = refreshed;
    if (isTerminalRunStatus(refreshed.status)) poller.sawTerminal = true;
    if (!becameTerminal) break;
    // The run finished while we read: entries written meanwhile are still unread.
  }
  return { run: current, after, total, fresh };
}

async function tick(runId: string, poller: Poller): Promise<void> {
  poller.timer = undefined;
  const generation = poller.generation;
  const alive = () => pollers.get(runId) === poller && poller.generation === generation;
  let delay: number;
  try {
    const result = await readAll(runId, poller, alive);
    if (!result || !alive()) return;

    for (const e of result.fresh) {
      poller.seen.add(e.id);
      poller.bySubRun[e.run_id] = [...(poller.bySubRun[e.run_id] ?? []), e].slice(-KEEP);
    }
    poller.flat = [...poller.flat, ...result.fresh].slice(-KEEP);
    poller.after = result.after;
    const now = Date.now();
    if (result.fresh.length > 0) poller.lastNewAt = now;
    poller.failures = 0;
    publish(poller, {
      run: result.run,
      seats: seatsOf(result.run),
      entries: poller.flat,
      entriesBySubRun: poller.bySubRun,
      total: result.total,
      lastUpdated: new Date(),
      loadError: null,
      connection: 'live',
      errorKind: null,
      incompleteFinalRead: false,
    });
    if (isTerminalRunStatus(result.run.status)) {
      poller.running = false;
      return;
    }
    delay = now - poller.lastNewAt >= IDLE_AFTER_MS ? IDLE_MS : FAST_MS;
  } catch (err) {
    if (!alive()) return;
    const kind = classify(err);
    if (kind) {
      poller.running = false;
      publish(poller, { loadError: err, connection: 'error', errorKind: kind });
      return;
    }
    poller.failures += 1;
    delay = ERROR_BACKOFF_MS[Math.min(poller.failures, ERROR_BACKOFF_MS.length) - 1];
    publish(poller, {
      loadError: err,
      connection: poller.failures >= DISCONNECTED_AFTER ? 'disconnected' : 'stale',
      errorKind: null,
      incompleteFinalRead: poller.sawTerminal,
    });
  }
  poller.timer = setTimeout(() => void tick(runId, poller), delay);
}

function join(runId: string): Poller {
  let poller = pollers.get(runId);
  if (!poller) {
    poller = {
      snapshot: EMPTY,
      listeners: new Set(),
      running: false,
      generation: 0,
      timer: undefined,
      after: 0,
      flat: [],
      bySubRun: {},
      seen: new Set(),
      lastNewAt: Date.now(),
      failures: 0,
      sawTerminal: false,
    };
    pollers.set(runId, poller);
  }
  // A terminal run has no poll loop left; a new subscriber fetches it once more.
  if (!poller.running) {
    poller.running = true;
    poller.lastNewAt = Date.now();
    void tick(runId, poller);
  }
  return poller;
}

function leave(runId: string, poller: Poller) {
  if (poller.listeners.size > 0) return;
  if (poller.timer) clearTimeout(poller.timer);
  poller.running = false;
  pollers.delete(runId);
}

/** Publish a mutation/reconciliation result and drain from the existing cursor, even if terminal. */
export function setPolledRun(runId: string, run: RunView) {
  const poller = pollers.get(runId);
  if (!poller) return;
  // Ignore any older in-flight read and replace a scheduled tick with a fresh one.
  poller.generation += 1;
  if (poller.timer) clearTimeout(poller.timer);
  poller.timer = undefined;
  poller.running = true;
  poller.sawTerminal = isTerminalRunStatus(run.status);
  poller.failures = 0;
  poller.lastNewAt = Date.now();
  publish(poller, { run, seats: seatsOf(run), incompleteFinalRead: false });
  void tick(runId, poller);
}

/**
 * Subscribes to one run's poll. `onTick` fires after every successful poll; `onStatusChange`
 * fires when the run status changes (including the first load). Both are read through a ref, so
 * callers may pass fresh closures.
 */
export function useRunPolling(
  runId: string | null,
  options: { onTick?: () => void; onStatusChange?: () => void } = {},
): RunPollState {
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  // Stable subscribe/getSnapshot per run id: an inline closure would resubscribe on every render.
  const subscribe = useCallback(
    (listener: () => void) => {
      if (runId === null) return () => {};
      const poller = join(runId);
      poller.listeners.add(listener);
      return () => {
        poller.listeners.delete(listener);
        leave(runId, poller);
      };
    },
    [runId],
  );
  const getSnapshot = useCallback(
    () => (runId === null ? EMPTY : (pollers.get(runId)?.snapshot ?? EMPTY)),
    [runId],
  );
  const state = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY);

  const lastUpdated = state.lastUpdated;
  useEffect(() => {
    if (lastUpdated) latest.current.onTick?.();
  }, [lastUpdated]);

  const status = state.run?.status;
  useEffect(() => {
    if (status) latest.current.onStatusChange?.();
  }, [status]);

  return state;
}
