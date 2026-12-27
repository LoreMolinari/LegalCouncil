import type Database from 'better-sqlite3';
import { readStrictV2Progress, type StrictV2ProgressRow } from '../db/strict-v2-progress.js';
import type { RunCostEvent, RunProgressEvent } from './run-spawn.js';

type Callbacks = {
  onProgress?: (event: RunProgressEvent) => void;
  onCost?: (event: RunCostEvent) => void;
  onError: (error: unknown) => void;
};

type Options = Callbacks & {
  db: Database.Database;
  rootId: string;
  generation: number;
  cap: number;
  intervalMs?: number;
};

type Turn = { phaseId: string; act: string };
type State = { spend: number; turns: Map<string, Turn>; phases: Map<string, string> };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid strict v2 progress journal');
  return value as Record<string, unknown>;
}

function checkpoint(row: StrictV2ProgressRow): Record<string, unknown> {
  const envelope = object(row.envelope);
  if (envelope.kind !== row.kind || !row.childId) throw new Error('Invalid progress identity');
  const child = object(envelope.child);
  if (child.id !== row.childId) throw new Error('Invalid progress child');
  return object(child.checkpoint);
}

function openTurn(value: unknown): Turn {
  const turn = object(value);
  const definition = object(turn.turn);
  if (typeof turn.phaseId !== 'string' || typeof definition.act !== 'string')
    throw new Error('Invalid progress turn');
  return { phaseId: turn.phaseId, act: definition.act };
}

function reportCost(row: StrictV2ProgressRow, options: Options, state: State): void {
  if (!row.cost) return;
  state.spend += row.cost.cost_usd;
  if (row.generation !== options.generation) return;
  options.onCost?.({
    timestamp: row.cost.timestamp,
    provider: row.cost.provider,
    model: row.cost.model,
    cost_usd: row.cost.cost_usd,
    input_tokens: row.cost.input_tokens ?? undefined,
    output_tokens: row.cost.output_tokens ?? undefined,
    total_tokens: row.cost.total_tokens ?? undefined,
  });
}

function reportOpen(
  childId: string,
  cp: Record<string, unknown>,
  options: Options,
  state: State,
  active: boolean,
): void {
  const turn = openTurn(cp.openTurn);
  state.turns.set(childId, turn);
  if (active) {
    if (state.phases.get(childId) !== turn.phaseId)
      options.onProgress?.({ type: 'phase_start', run_id: childId, phase_id: turn.phaseId });
    options.onProgress?.({
      type: 'turn_start',
      run_id: childId,
      phase_id: turn.phaseId,
      turn_act: turn.act,
      current_spend: state.spend,
      cap: options.cap,
    });
  }
  state.phases.set(childId, turn.phaseId);
}

function reportTurnOrFinish(
  row: StrictV2ProgressRow,
  cp: Record<string, unknown>,
  options: Options,
  state: State,
  active: boolean,
): void {
  const childId = row.childId!;
  if (row.kind === 'checkpoint') {
    const turn = state.turns.get(childId);
    if (!turn) throw new Error('Strict v2 progress turn missing');
    state.turns.delete(childId);
    if (active)
      options.onProgress?.({
        type: 'turn_complete',
        run_id: childId,
        phase_id: turn.phaseId,
        turn_act: turn.act,
        current_spend: state.spend,
        cap: options.cap,
      });
  } else {
    state.turns.delete(childId);
    const terminal = object(cp.terminal);
    if (active && (terminal.status === 'stopped' || terminal.status === 'stopped_at_cap'))
      options.onProgress?.({
        type: terminal.status === 'stopped' ? 'run_stopped' : 'cap_reached',
        run_id: childId,
        current_spend: state.spend,
        cap: options.cap,
      });
  }
}

function consume(row: StrictV2ProgressRow, options: Options, state: State): void {
  reportCost(row, options, state);
  if (!row.childId || !['open', 'checkpoint', 'finish'].includes(row.kind)) return;
  const cp = checkpoint(row);
  const active = row.generation === options.generation;
  if (row.kind === 'open') reportOpen(row.childId, cp, options, state, active);
  else reportTurnOrFinish(row, cp, options, state, active);
}

/**
 * Observe one supervised generation. Start before spawning, then call close() after the
 * worker has exited and settlement has finished, before closing the database. close()
 * performs the final synchronous drain. Polling reports only committed evidence and is
 * observational: it neither authorizes execution nor controls the worker on callback failure.
 *
 * Revisions before this generation reconstruct spend and open turns without replaying
 * callbacks. Delivery is at most once per observer, not durable across process restarts.
 * Unknown or incomplete costs are not invented; failed-call costs are lower bounds.
 */
export function observeStrictV2Progress(options: Options): {
  poll(): void;
  close(): void;
} {
  const { db, rootId, generation, cap, onError } = options;
  const intervalMs = options.intervalMs ?? 100;
  if (
    !rootId ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !Number.isFinite(cap) ||
    cap <= 0 ||
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 1
  )
    throw new Error('Invalid strict v2 progress options');

  let revision = 0;
  let closed = false;
  let polling = false;
  const state: State = { spend: 0, turns: new Map(), phases: new Map() };

  function poll(): void {
    if (closed || polling) return;
    polling = true;
    try {
      for (const row of readStrictV2Progress(db, rootId, revision)) {
        if (row.revision !== revision + 1) throw new Error('Strict v2 progress journal gap');
        revision = row.revision;
        consume(row, options, state);
      }
    } catch (error) {
      closed = true;
      clearInterval(timer);
      onError(error);
    } finally {
      polling = false;
    }
  }

  const timer = setInterval(poll, intervalMs);
  timer.unref();
  return {
    poll,
    close() {
      if (closed) return;
      poll();
      closed = true;
      clearInterval(timer);
    },
  };
}
