import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { getRunById, sumRunningCaps } from '../../src/db/runs.js';
import * as settlement from '../../src/db/strict-v2-root-settlement.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { ServiceError } from '../../src/services/errors.js';
import { createRunRecord } from '../../src/services/run-estimate.js';
import { startLaunch } from '../../src/services/run-launch.js';
import { startProductionStrictV2MockLaunch } from '../../src/services/run-spawn.js';
import { previewResume } from '../../src/services/run-resume.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const directories = new Set<string>();

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'lc-production-strict-launch-'));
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
  return { db, run, directory };
}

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

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.clear();
});

describe('production strict v2 mock launch', () => {
  it.each(['mock', 'openai', 'anthropic', 'litellm', 'unsupported'])(
    'rejects a custom provider before side effects for configured %s',
    async (configured) => {
      const { db, run } = fixture();
      const registry = new LaunchRegistry();
      const provider = { callAgent: vi.fn(), getName: vi.fn(), close: vi.fn() };
      const onProgress = vi.fn();
      const onCost = vi.fn();
      const log = vi.fn();
      try {
        setAppState(db, 'config.default_provider', configured);
        const before = getRunById(db, run.id);
        const changes = db.prepare('SELECT total_changes()').pluck().get();
        await expect(
          startLaunch(db, run.id, { registry, provider, onProgress, onCost }, log),
        ).rejects.toThrow(
          new ServiceError(
            'validation',
            'New strict launches do not accept a provider override; configure a supported provider in settings',
          ),
        );
        expect(db.prepare('SELECT total_changes()').pluck().get()).toBe(changes);
        expect(getRunById(db, run.id)).toEqual(before);
        expect(sumRunningCaps(db)).toBe(0);
        expect(
          db.prepare('SELECT count(*) FROM runs WHERE parent_run_id = ?').pluck().get(run.id),
        ).toBe(0);
        expect(
          db.prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?').pluck().get(run.id),
        ).toBe(0);
        expect(registry.has(run.id)).toBe(false);
        expect(provider.callAgent).not.toHaveBeenCalled();
        expect(provider.getName).not.toHaveBeenCalled();
        expect(provider.close).not.toHaveBeenCalled();
        expect(onProgress).not.toHaveBeenCalled();
        expect(onCost).not.toHaveBeenCalled();
        expect(log).not.toHaveBeenCalled();
      } finally {
        db.close();
      }
    },
  );

  it('rejects an unsupported configured provider without falling back to legacy launch', async () => {
    const { db, run } = fixture();
    const registry = new LaunchRegistry();
    try {
      setAppState(db, 'config.default_provider', 'unsupported');
      const changes = db.prepare('SELECT total_changes()').pluck().get();
      await expect(startLaunch(db, run.id, { registry })).rejects.toMatchObject({
        code: 'precondition',
        message: expect.stringContaining('selected provider is "unsupported"'),
      });
      expect(db.prepare('SELECT total_changes()').pluck().get()).toBe(changes);
      expect(getRunById(db, run.id)?.status).toBe('pending');
      expect(sumRunningCaps(db)).toBe(0);
      expect(registry.has(run.id)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('commits a strict snapshot and publishes legacy-visible results', async () => {
    const { db, run } = fixture();
    const registry = new LaunchRegistry();
    const onProgress = vi.fn();
    const onCost = vi.fn();
    try {
      useSourceWorker();
      const handle = await startLaunch(db, run.id, {
        registry,
        capUsd: 7,
        onProgress,
        onCost,
      });
      expect(await handle.done).toMatchObject({
        runId: run.id,
        status: 'completed',
        total_spend_usd: 0,
        outcome_count: 1,
      });
      expect(getRunById(db, run.id)).toMatchObject({ status: 'completed', cost_cap_usd: 7 });
      expect(sumRunningCaps(db)).toBe(0);
      expect(
        db.prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?').pluck().get(run.id),
      ).toBe(1);
      expect(
        db
          .prepare('SELECT count(*) FROM strict_v2_call_receipts WHERE root_id = ?')
          .pluck()
          .get(run.id),
      ).toBeGreaterThan(0);
      expect(
        db.prepare('SELECT count(*) FROM run_outcomes WHERE run_id = ?').pluck().get(run.id),
      ).toBe(1);
      expect(
        db.prepare('SELECT count(*) FROM transcripts WHERE run_id = ?').pluck().get(`${run.id}-1`),
      ).toBeGreaterThan(0);
      expect(onProgress).toHaveBeenCalled();
      expect(onCost).toHaveBeenCalled();
      expect(registry.has(run.id)).toBe(false);
    } finally {
      db.close();
    }
  }, 30000);

  it('retains the strict reservation instead of calling the legacy finisher on settlement failure', async () => {
    const { db, run } = fixture();
    try {
      useSourceWorker();
      vi.spyOn(settlement, 'settleStrictV2OfflineMock').mockImplementation(() => {
        throw new Error('settlement unavailable');
      });
      const handle = await startLaunch(db, run.id, { registry: new LaunchRegistry() });
      await expect(handle.done).rejects.toThrow(/reservation remains held/);
      expect(getRunById(db, run.id)?.status).toBe('running');
      expect(sumRunningCaps(db)).toBe(10);
      expect(
        db.prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?').pluck().get(run.id),
      ).toBe(1);
    } finally {
      db.close();
    }
  }, 30000);

  it('does not fall back to legacy execution when strict startup is unavailable', async () => {
    const { db, run } = fixture();
    try {
      const spawn = vi
        .spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker')
        .mockImplementation(() => {
          throw new Error('worker unavailable');
        });
      await expect(startLaunch(db, run.id, { registry: new LaunchRegistry() })).rejects.toThrow(
        /acknowledgement unavailable/,
      );
      expect(spawn).toHaveBeenCalledOnce();
      expect(getRunById(db, run.id)?.status).toBe('pending');
      expect(sumRunningCaps(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it.each([
    ['LC_MOCK_FAIL_AT', '0'],
    ['LC_MOCK_FAIL_AT', '01'],
    ['LC_MOCK_FAIL_AT', '9007199254740992'],
    ['LC_MOCK_FAIL_AT', ''],
    ['LC_MOCK_INTERRUPT_AFTER_TURN', '0'],
    ['LC_MOCK_INTERRUPT_AFTER_TURN', '01'],
    ['LC_MOCK_INTERRUPT_AFTER_TURN', '9007199254740992'],
    ['LC_MOCK_INTERRUPT_AFTER_TURN', ''],
    ['LC_MOCK_TEST_GATE', 'relative-path'],
    ['LC_MOCK_TEST_GATE', ''],
    ['LC_MOCK_TEST_GATE', '/tmp/../tmp/gate'],
    ['LC_MOCK_TEST_GATE', `/${'a'.repeat(4096)}`],
  ])('refuses invalid %s before reservation', async (key, value) => {
    const { db, run } = fixture();
    try {
      vi.stubEnv(key, value);
      await expect(startLaunch(db, run.id, { registry: new LaunchRegistry() })).rejects.toThrow(
        /Invalid strict mock test controls/,
      );
      expect(getRunById(db, run.id)?.status).toBe('pending');
      expect(sumRunningCaps(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('records an injected post-dispatch failure as uncertain and retains the reservation', async () => {
    const { db, run } = fixture();
    try {
      vi.stubEnv('LC_MOCK_FAIL_AT', '2');
      useSourceWorker();
      const handle = await startLaunch(db, run.id, { registry: new LaunchRegistry() });
      await expect(handle.done).rejects.toThrow(/reservation remains held/);
      expect(getRunById(db, run.id)?.status).toBe('running');
      expect(sumRunningCaps(db)).toBe(10);
      const receipts = db
        .prepare(
          'SELECT phase, call_id FROM strict_v2_call_receipts WHERE root_id = ? ORDER BY rowid',
        )
        .all(run.id) as Array<{ phase: string; call_id: string }>;
      expect(receipts.map((receipt) => receipt.phase)).toEqual([
        'dispatch',
        'success',
        'dispatch',
        'failure',
      ]);
      expect(receipts[2].call_id).toBe(receipts[3].call_id);
      expect(previewResume(db, run.id)).toMatchObject({ eligible: false });
    } finally {
      db.close();
    }
  }, 30000);

  it('waits at the second dispatched call until the gate is released', async () => {
    const { db, run, directory } = fixture();
    const gate = join(directory, 'release');
    try {
      vi.stubEnv('LC_MOCK_TEST_GATE', gate);
      useSourceWorker();
      const handle = await startLaunch(db, run.id, { registry: new LaunchRegistry() });
      await vi.waitFor(
        () => {
          expect(
            db
              .prepare(
                "SELECT count(*) FROM strict_v2_call_receipts WHERE root_id = ? AND phase = 'dispatch'",
              )
              .pluck()
              .get(run.id),
          ).toBe(2);
        },
        { timeout: 10000 },
      );
      expect(sumRunningCaps(db)).toBe(10);
      writeFileSync(gate, '');
      expect(await handle.done).toMatchObject({ status: 'completed' });
      expect(sumRunningCaps(db)).toBe(0);
    } finally {
      db.close();
    }
  }, 30000);

  it('shuts down promptly while a dispatched call is gated without releasing its reservation', async () => {
    const { db, run, directory } = fixture();
    const registry = new LaunchRegistry();
    try {
      vi.stubEnv('LC_MOCK_TEST_GATE', join(directory, 'release'));
      useSourceWorker();
      const handle = await startLaunch(db, run.id, { registry });
      await vi.waitFor(
        () => {
          expect(
            db
              .prepare(
                "SELECT count(*) FROM strict_v2_call_receipts WHERE root_id = ? AND phase = 'dispatch'",
              )
              .pluck()
              .get(run.id),
          ).toBe(2);
        },
        { timeout: 10000 },
      );
      await registry.stopAll(5000);
      await expect(handle.done).rejects.toThrow(/reservation remains held/);
      expect(registry.has(run.id)).toBe(false);
      expect(sumRunningCaps(db)).toBe(10);
      const phases = db
        .prepare('SELECT phase FROM strict_v2_call_receipts WHERE root_id = ? ORDER BY rowid')
        .pluck()
        .all(run.id);
      expect(phases).toEqual(['dispatch', 'success', 'dispatch', 'failure']);
      expect(previewResume(db, run.id)).toMatchObject({ eligible: false });
    } finally {
      db.close();
    }
  }, 30000);

  it('rejects provider overrides on the strict spawn boundary', async () => {
    const { db, run } = fixture();
    const provider = {
      callAgent: vi.fn(async () => ({ content: 'unexpected', isAiGenerated: true })),
      getName: () => 'fake',
      close: vi.fn(),
    };
    try {
      await expect(
        startProductionStrictV2MockLaunch(db, run.id, { registry: new LaunchRegistry(), provider }),
      ).rejects.toThrow(/does not accept a provider override/);
      expect(provider.callAgent).not.toHaveBeenCalled();
      expect(getRunById(db, run.id)?.status).toBe('pending');
    } finally {
      db.close();
    }
  });
});
