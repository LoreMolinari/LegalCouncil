import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { observeStrictV2Progress } from '../../src/services/strict-v2-progress.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import type { OpenTurn } from '../../src/types/run-store.js';

const resources: Array<() => void> = [];
afterEach(() => {
  for (const dispose of resources.splice(0).reverse()) dispose();
  vi.useRealTimers();
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'strict-progress-'));
  const path = join(directory, 'test.db');
  const { db, input } = strictV2InitialFixture(path);
  const reader = new Database(path, { readonly: true });
  resources.push(() => rmSync(directory, { recursive: true, force: true }));
  resources.push(
    () => db.close(),
    () => reader.close(),
  );
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  const writes = strictV2WorkerWrites({
    db,
    generation: 1,
    processIdentity: 'test-process',
    handshakeNonceId: 'nonce',
  });
  const write = (expectedRevision: number) => ({
    lease: { rootId: 'root', epoch: 1 },
    childId: 'child',
    expectedRevision,
  });
  const turn: OpenTurn = {
    ordinal: 1,
    phaseId: 'phase',
    turn: { actor: 'a', act: 'plea' },
    roundIndex: null,
    visible: false,
    actors: [{ actorId: 'a', progress: { state: 'pending' } }],
  };
  const progress = vi.fn();
  const cost = vi.fn();
  const error = vi.fn();
  const observer = observeStrictV2Progress({
    db: reader,
    rootId: 'root',
    generation: 1,
    cap: 2,
    intervalMs: 10,
    onProgress: progress,
    onCost: cost,
    onError: error,
  });
  resources.push(() => observer.close());
  return { db, input, owner, writes, write, turn, observer, progress, cost, error };
}

describe('strict v2 progress observer', () => {
  it('reports committed turn and zero-cost events once, including the final drain', () => {
    const f = fixture();
    f.writes.openTurn(f.owner, f.write(1), f.input.checkpoints[0].machine, f.turn);
    f.writes.dispatchActor(f.owner, f.write(2), 0, 'call');
    f.observer.poll();
    f.observer.poll();
    expect(f.progress.mock.calls.map(([event]) => event.type)).toEqual([
      'phase_start',
      'turn_start',
    ]);
    f.writes.actorSucceeded(
      f.owner,
      f.write(3),
      0,
      'call',
      { content: 'answer', actType: 'written', isAiGenerated: true },
      { id: 'call', runId: 'child', provider: 'mock', model: 'mock', costUsd: 0 },
      true,
    );
    f.writes.checkpointTurn(f.owner, f.write(4), f.input.checkpoints[0].machine);
    f.observer.close();
    f.observer.close();
    expect(f.cost).toHaveBeenCalledTimes(1);
    expect(f.cost).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'mock',
        model: 'mock',
        cost_usd: 0,
        input_tokens: undefined,
        total_tokens: undefined,
      }),
    );
    expect(f.progress.mock.calls.map(([event]) => event.type)).toEqual([
      'phase_start',
      'turn_start',
      'turn_complete',
    ]);
    expect(f.progress.mock.calls[2][0]).toMatchObject({
      run_id: 'child',
      phase_id: 'phase',
      turn_act: 'plea',
      current_spend: 0,
      cap: 2,
    });
    expect(f.error).not.toHaveBeenCalled();
  });

  it('reports a failed-call lower bound but not a made-up completion', () => {
    const f = fixture();
    f.writes.openTurn(f.owner, f.write(1), f.input.checkpoints[0].machine, f.turn);
    f.writes.dispatchActor(f.owner, f.write(2), 0, 'failed');
    f.writes.actorFailed(f.owner, f.write(3), 0, 'failed', 'uncertain', {
      id: 'failed',
      runId: 'child',
      provider: 'mock',
      model: 'mock',
      costUsd: 0.25,
      inputTokens: 3,
      outputTokens: 4,
    });
    f.observer.close();
    expect(f.cost).toHaveBeenCalledWith(
      expect.objectContaining({ cost_usd: 0.25, total_tokens: 7 }),
    );
    expect(f.progress.mock.calls.map(([event]) => event.type)).toEqual([
      'phase_start',
      'turn_start',
    ]);
  });

  it('reconstructs old spend without replaying earlier generations', () => {
    const f = fixture();
    f.writes.openTurn(f.owner, f.write(1), f.input.checkpoints[0].machine, f.turn);
    f.writes.dispatchActor(f.owner, f.write(2), 0, 'old-call');
    f.writes.actorSucceeded(
      f.owner,
      f.write(3),
      0,
      'old-call',
      { content: 'answer', actType: 'written', isAiGenerated: true },
      { id: 'old-call', runId: 'child', provider: 'mock', model: 'mock', costUsd: 0.25 },
      true,
    );
    const observer = observeStrictV2Progress({
      db: f.db,
      rootId: 'root',
      generation: 2,
      cap: 2,
      onProgress: f.progress,
      onCost: f.cost,
      onError: f.error,
    });
    observer.close();
    expect(f.progress).not.toHaveBeenCalled();
    expect(f.cost).not.toHaveBeenCalled();
    expect(f.error).not.toHaveBeenCalled();
  });

  it('reports a committed terminal stop or cap', () => {
    const f = fixture();
    const terminal = {
      status: 'stopped_at_cap' as const,
      sentenza: {
        run_id: 'child',
        procedure_id: 'p',
        fatti: '',
        diritto: '',
        motivazione: '',
        dispositivo: '',
        normalized_outcome: 'partial',
        labelled_simulata: true as const,
      },
    };
    f.writes.finishChild(
      f.owner,
      f.write(1),
      { ...f.input.checkpoints[0].machine, status: 'stopped_at_cap' },
      terminal,
    );
    f.observer.close();
    expect(f.progress).toHaveBeenCalledWith({
      type: 'cap_reached',
      run_id: 'child',
      current_spend: 0,
      cap: 2,
    });
    expect(f.error).not.toHaveBeenCalled();
  });

  it('never observes rolled-back writes and stops polling after callback errors', () => {
    vi.useFakeTimers();
    const f = fixture();
    f.db.exec('BEGIN');
    expect(() =>
      f.writes.openTurn(f.owner, f.write(1), f.input.checkpoints[0].machine, f.turn),
    ).toThrow();
    f.db.exec('ROLLBACK');
    vi.advanceTimersByTime(10);
    expect(f.progress).not.toHaveBeenCalled();
    f.progress.mockImplementation(() => {
      throw new Error('consumer failed');
    });
    f.writes.openTurn(f.owner, f.write(1), f.input.checkpoints[0].machine, f.turn);
    vi.advanceTimersByTime(10);
    expect(f.error).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    f.observer.close();
    expect(f.progress).toHaveBeenCalledTimes(1);
  });

  it('rejects an uncommitted read and invokes no callback', () => {
    const f = fixture();
    const error = vi.fn();
    const observer = observeStrictV2Progress({
      db: f.db,
      rootId: 'root',
      generation: 1,
      cap: 2,
      onError: error,
      onProgress: f.progress,
    });
    f.db.exec('BEGIN');
    observer.poll();
    f.db.exec('ROLLBACK');
    expect(error).toHaveBeenCalledTimes(1);
    expect(f.progress).not.toHaveBeenCalled();
    observer.close();
  });
});
