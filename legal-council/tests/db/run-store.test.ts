/**
 * The engine's RunStore over the real database (db/run-store.ts): sequence numbers per run,
 * ordering, timestamps, cost rows with and without token counts, and exact-id spend.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { applyMigrations, createCase, createRun, openTestDb, resetDb } from '../../src/db/index.js';
import { createRunStore } from '../../src/db/run-store.js';

let db: Database.Database;

beforeEach(() => {
  resetDb();
  db = openTestDb();
  applyMigrations(db);
  createCase(db, {
    id: 'case-1',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2023-03-15',
  });
  for (const id of ['run-1', 'run-1-1', 'run-2']) {
    createRun(db, {
      id,
      case_id: 'case-1',
      procedure_id: 'civil_ordinary',
      procedure_version: '2',
      n_runs: 1,
      axes_json: '{}',
    });
  }
});

const act = (runId: string, content: string, isAi = true) => ({
  id: `${runId}-${content}`,
  run_id: runId,
  actor: 'giudice',
  actType: 'written' as const,
  content,
  isAiGenerated: isAi,
  phaseId: 'phase-1',
  turnAct: 'ruling',
});

describe('run store: transcript', () => {
  it('numbers each run from 1 and reads it back in sequence order', () => {
    const store = createRunStore(db);
    store.appendTranscript(act('run-1', 'a'));
    store.appendTranscript(act('run-2', 'x'));
    store.appendTranscript(act('run-1', 'b', false));

    const entries = store.readTranscript('run-1');
    expect(entries.map((e) => [e.sequence_number, e.content])).toEqual([
      [1, 'a'],
      [2, 'b'],
    ]);
    expect(entries[0].is_ai_generated).toBe(true);
    expect(entries[1].is_ai_generated).toBe(false);
    expect(entries[0].phase_id).toBe('phase-1');
    expect(entries[0].turn_act).toBe('ruling');
  });

  it('reads exactly the run id asked for, not its sub-runs', () => {
    const store = createRunStore(db);
    store.appendTranscript(act('run-1-1', 'sub'));
    expect(store.readTranscript('run-1')).toEqual([]);
    expect(store.readTranscript('run-1-1')).toHaveLength(1);
  });

  it('stores created_at with the same timestamp as the entry', () => {
    createRunStore(db).appendTranscript(act('run-1', 'a'));
    const row = db
      .prepare("SELECT timestamp, created_at FROM transcripts WHERE run_id = 'run-1'")
      .get() as { timestamp: string; created_at: string };
    expect(row.created_at).toBe(row.timestamp);
    expect(row.created_at).not.toBe('');
  });
});

describe('run store: cost', () => {
  it('records costs and sums them for exactly the run id', () => {
    const store = createRunStore(db);
    store.recordCost({
      id: 'c1',
      runId: 'run-1',
      provider: 'openai',
      model: 'gpt-x',
      costUsd: 0.25,
      inputTokens: 100,
      outputTokens: 50,
    });
    store.recordCost({
      id: 'c2',
      runId: 'run-1',
      provider: 'openai',
      model: 'gpt-x',
      costUsd: 0.5,
    });
    store.recordCost({ id: 'c3', runId: 'run-2', provider: 'openai', model: 'gpt-x', costUsd: 9 });

    expect(store.runSpend('run-1')).toBeCloseTo(0.75);
    expect(store.runSpend('run-1-1')).toBe(0);
    const events = store.readCostEvents('run-1');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      provider: 'openai',
      model: 'gpt-x',
      cost_usd: 0.25,
      input_tokens: 100,
      output_tokens: 50,
      total_tokens: 150,
    });
    expect(events[1].input_tokens).toBeUndefined();
    expect(events[1].total_tokens).toBeUndefined();
  });

  it('returns no spend and no events for a run without cost rows', () => {
    const store = createRunStore(db);
    expect(store.runSpend('run-2')).toBe(0);
    expect(store.readCostEvents('run-2')).toEqual([]);
  });
});
