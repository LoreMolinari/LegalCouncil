import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { getRunById, sumRunningCaps } from '../../src/db/runs.js';
import * as settlement from '../../src/db/strict-v2-root-settlement.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { createRunRecord } from '../../src/services/run-estimate.js';
import { startStrictV2MockLaunch } from '../../src/services/strict-v2-launch-adapter.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import * as progressObserver from '../../src/services/strict-v2-progress.js';
import * as supervisor from '../../src/services/strict-v2-supervisor.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const directories = new Set<string>();

function useSourceWorker() {
  const spawn = exitWorker.spawnStrictV2HandshakenExitWorker;
  return vi
    .spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker')
    .mockImplementation((binding, command, _args, options, timeout, startup, gated, graceful) =>
      spawn(
        binding,
        command,
        [
          fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
          fileURLToPath(
            new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url),
          ),
        ],
        options,
        timeout,
        startup,
        gated,
        graceful,
      ),
    );
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'lc-v2-launch-adapter-'));
  directories.add(directory);
  const { db } = strictV2InitialFixture(join(directory, 'launch.sqlite'));
  db.exec("DELETE FROM runs WHERE id IN ('child', 'root')");
  db.prepare(
    "INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized) VALUES ('d', 'case', 'Facts', 'Issues', 'Timeline', 1)",
  ).run();
  setAppState(db, 'config.default_provider', 'mock');
  setAppState(db, 'config.global_budget_usd', '100');
  const run = createRunRecord(db, 'case', {
    procedureId: 'civil_ordinary',
    nRuns: 1,
    capUsd: 10,
  });
  return { db, run };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.clear();
});

describe('strict v2 mock launch adapter', () => {
  it('starts an actual configured launch and retains its root reservation after worker exit', async () => {
    const { db, run } = fixture();
    const registry = new LaunchRegistry();
    try {
      useSourceWorker();
      const handle = await startStrictV2MockLaunch(db, run.id, { registry, capUsd: 7 });
      expect(handle.runId).toBe(run.id);
      expect(registry.has(run.id)).toBe(true);
      expect(await handle.done).toEqual({ status: 'reservation_retained', reason: 'child_exited' });
      expect(registry.has(run.id)).toBe(false);
      expect(getRunById(db, run.id)).toMatchObject({ status: 'running', cost_cap_usd: 7 });
      expect(sumRunningCaps(db)).toBe(7);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE root_id = ?').pluck().get(run.id),
      ).toBe('drained');
      expect(
        db
          .prepare('SELECT count(*) FROM strict_v2_call_receipts WHERE root_id = ?')
          .pluck()
          .get(run.id),
      ).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  }, 30000);

  it('forwards committed progress and costs before done, including the final drain', async () => {
    const { db, run } = fixture();
    const registry = new LaunchRegistry();
    const onProgress = vi.fn();
    const onCost = vi.fn();
    try {
      useSourceWorker();
      const observe = vi.spyOn(progressObserver, 'observeStrictV2Progress');
      const spawn = vi.spyOn(supervisor, 'superviseStrictV2MockLaunch');
      const handle = await startStrictV2MockLaunch(db, run.id, {
        registry,
        capUsd: 7,
        onProgress,
        onCost,
      });
      expect(observe.mock.invocationCallOrder[0]).toBeLessThan(spawn.mock.invocationCallOrder[0]);
      expect(await handle.done).toEqual({ status: 'reservation_retained', reason: 'child_exited' });
      expect(onProgress).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'turn_start', run_id: `${run.id}-1`, cap: 7 }),
      );
      expect(onProgress).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'turn_complete', run_id: `${run.id}-1`, cap: 7 }),
      );
      const costs = db
        .prepare(
          'SELECT count(*) FROM cost_events WHERE run_id IN (SELECT id FROM runs WHERE parent_run_id = ?)',
        )
        .pluck()
        .get(run.id);
      expect(onCost.mock.calls.length).toBe(costs);
      expect(onCost).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'mock', model: 'mock', cost_usd: 0 }),
      );
      expect(sumRunningCaps(db)).toBe(7);
    } finally {
      db.close();
    }
  }, 30000);

  it('ignores throwing consumers and preserves settlement and later event delivery', async () => {
    const { db, run } = fixture();
    const registry = new LaunchRegistry();
    const onProgress = vi.fn(() => {
      throw new Error('progress failed');
    });
    const onCost = vi.fn(() => {
      throw new Error('cost failed');
    });
    try {
      useSourceWorker();
      const handle = await startStrictV2MockLaunch(
        db,
        run.id,
        { registry, onProgress, onCost },
        { afterCleanExit: true },
      );
      expect(await handle.done).toEqual({ status: 'settled', workerStatus: 'completed' });
      expect(onProgress.mock.calls.length).toBeGreaterThan(1);
      expect(onCost.mock.calls.length).toBeGreaterThan(0);
      expect(sumRunningCaps(db)).toBe(0);
    } finally {
      db.close();
    }
  }, 30000);

  it('closes the observer after a registration error without spawning', async () => {
    const { db, run } = fixture();
    const registry = new LaunchRegistry();
    try {
      const observe = vi.spyOn(progressObserver, 'observeStrictV2Progress');
      const clear = vi.spyOn(globalThis, 'clearInterval');
      vi.spyOn(registry, 'register').mockImplementation(() => {
        throw new Error('registry failed');
      });
      const spawn = vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker');
      await expect(startStrictV2MockLaunch(db, run.id, { registry })).rejects.toThrow(
        'registry failed',
      );
      expect(observe).toHaveReturnedTimes(1);
      expect(clear).toHaveBeenCalledOnce();
      expect(spawn).not.toHaveBeenCalled();
      expect(sumRunningCaps(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('waits for worker exit after startup rejection before closing the observer', async () => {
    const { db, run } = fixture();
    const registry = new LaunchRegistry();
    let finish!: (outcome: { status: 'reservation_retained'; reason: 'startup_failed' }) => void;
    const workerDone = new Promise<{ status: 'reservation_retained'; reason: 'startup_failed' }>(
      (resolve) => {
        finish = resolve;
      },
    );
    const stop = vi.fn();
    const close = vi.fn();
    const startupError = new Error('startup rejected');
    try {
      vi.spyOn(progressObserver, 'observeStrictV2Progress').mockReturnValue({
        poll: vi.fn(),
        close,
      });
      vi.spyOn(supervisor, 'superviseStrictV2MockLaunch').mockReturnValue({
        startup: Promise.reject(startupError),
        done: workerDone,
        stop,
      });
      const launching = startStrictV2MockLaunch(db, run.id, { registry });
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      expect(close).not.toHaveBeenCalled();
      finish({ status: 'reservation_retained', reason: 'startup_failed' });
      await expect(launching).rejects.toBe(startupError);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      db.close();
    }
  });

  it('settles an opted-in offline launch only after the supervised child exits', async () => {
    const { db, run } = fixture();
    const registry = new LaunchRegistry();
    try {
      useSourceWorker();
      const handle = await startStrictV2MockLaunch(
        db,
        run.id,
        { registry, capUsd: 7 },
        { afterCleanExit: true },
      );
      expect(await handle.done).toEqual({ status: 'settled', workerStatus: 'completed' });
      expect(registry.has(run.id)).toBe(false);
      expect(getRunById(db, run.id)).toMatchObject({ status: 'completed', cost_cap_usd: 7 });
      expect(sumRunningCaps(db)).toBe(0);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE root_id = ?').pluck().get(run.id),
      ).toBe('drained');
      expect(
        db.prepare('SELECT status FROM runs WHERE parent_run_id = ?').pluck().get(run.id),
      ).toBe('completed');
      expect(
        db.prepare('SELECT count(*) FROM run_outcomes WHERE run_id = ?').pluck().get(run.id),
      ).toBeGreaterThan(0);
      expect(
        db
          .prepare(
            'SELECT count(*) FROM transcripts WHERE run_id IN (SELECT id FROM runs WHERE parent_run_id = ?)',
          )
          .pluck()
          .get(run.id),
      ).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  }, 30000);

  it('retains the cap when clean-exit settlement cannot be confirmed', async () => {
    const { db, run } = fixture();
    const registry = new LaunchRegistry();
    try {
      useSourceWorker();
      vi.spyOn(settlement, 'settleStrictV2OfflineMock').mockImplementation(() => {
        throw new Error('Settlement unavailable');
      });
      const handle = await startStrictV2MockLaunch(
        db,
        run.id,
        { registry, capUsd: 7 },
        { afterCleanExit: true },
      );
      expect(await handle.done).toEqual({
        status: 'reservation_retained',
        reason: 'settlement_unconfirmed',
      });
      expect(getRunById(db, run.id)?.status).toBe('running');
      expect(sumRunningCaps(db)).toBe(7);
      expect(registry.has(run.id)).toBe(false);
    } finally {
      db.close();
    }
  }, 30000);

  it('retains or settles consistently when stopped after the child handshake', async () => {
    const { db, run } = fixture();
    const registry = new LaunchRegistry();
    try {
      const spawn = useSourceWorker();
      const handle = await startStrictV2MockLaunch(
        db,
        run.id,
        { registry },
        { afterCleanExit: true },
      );
      await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      expect(spawn.mock.calls[0][7]).toBe(true);
      handle.stop();
      const outcome = await handle.done;
      expect(['reservation_retained', 'settled']).toContain(outcome.status);
      const root = getRunById(db, run.id);
      expect(['running', 'completed', 'stopped']).toContain(root?.status);
      expect(sumRunningCaps(db)).toBe(root?.status === 'running' ? 10 : 0);
      expect(registry.has(run.id)).toBe(false);
    } finally {
      db.close();
    }
  }, 30000);

  it('refuses non-mock configuration and unsupported launch options before registration', async () => {
    const { db, run } = fixture();
    const registry = new LaunchRegistry();
    try {
      setAppState(db, 'config.default_provider', 'openai');
      await expect(startStrictV2MockLaunch(db, run.id, { registry })).rejects.toMatchObject({
        code: 'precondition',
      });
      setAppState(db, 'config.default_provider', 'mock');
      const incompatible = { registry, provider: 'mock' };
      await expect(startStrictV2MockLaunch(db, run.id, incompatible)).rejects.toMatchObject({
        code: 'validation',
      });
      expect(registry.has(run.id)).toBe(false);
      expect(getRunById(db, run.id)?.status).toBe('pending');
      expect(sumRunningCaps(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('propagates a transaction-time budget refusal without reserving', async () => {
    const { db, run } = fixture();
    const registry = new LaunchRegistry();
    try {
      useSourceWorker();
      setAppState(db, 'config.global_budget_usd', '1');
      await expect(startStrictV2MockLaunch(db, run.id, { registry })).rejects.toMatchObject({
        code: 'budget_exceeded',
      });
      expect(registry.has(run.id)).toBe(false);
      expect(getRunById(db, run.id)?.status).toBe('pending');
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  }, 30000);
});
