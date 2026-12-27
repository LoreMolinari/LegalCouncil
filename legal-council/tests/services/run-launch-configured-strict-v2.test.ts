import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { getRunById, sumRunningCaps } from '../../src/db/runs.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { createRunRecord } from '../../src/services/run-estimate.js';
import { startLaunch } from '../../src/services/run-launch.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import * as supervisor from '../../src/services/strict-v2-configured-supervisor.js';
import { bindStrictPreparedHttpTransport } from '../../src/services/strict-http-transport.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const directories: string[] = [];

function fixture(provider: 'openai' | 'anthropic', facts = 'Facts') {
  const directory = mkdtempSync(join(tmpdir(), 'lc-configured-launch-'));
  directories.push(directory);
  const { db } = strictV2InitialFixture(join(directory, 'launch.sqlite'));
  db.exec("DELETE FROM runs WHERE id IN ('child', 'root')");
  db.prepare(
    "INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized) VALUES ('d', 'case', ?, 'Issues', 'Timeline', 1)",
  ).run(facts);
  setAppState(db, 'config.default_provider', provider);
  setAppState(
    db,
    'config.default_model',
    provider === 'openai' ? 'gpt-6-astra' : 'claude-opus-5-5',
  );
  setAppState(db, 'config.global_budget_usd', '100');
  vi.stubEnv(provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY', 'offline-test-key');
  const run = createRunRecord(db, 'case', { procedureId: 'civil_ordinary', nRuns: 1 });
  return { db, run };
}

function useSourceWorker() {
  const spawn = exitWorker.spawnStrictV2HandshakenExitWorker;
  vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(
    (binding, command, _args, options, timeout, startup, gated, graceful) =>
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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('configured production strict v2 routing', () => {
  it.each([
    ['openai', /at least 15\.31 USD: one gpt-6-astra call/],
    ['anthropic', /at least 2\.49 USD: one claude-opus-5-5 call/],
  ] as const)(
    'refuses a %s launch whose cap cannot cover one call, before any reservation',
    async (provider, message) => {
      const { db, run } = fixture(provider);
      const registry = new LaunchRegistry();
      try {
        const spawn = vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker');
        await expect(startLaunch(db, run.id, { registry, capUsd: 0.000001 })).rejects.toMatchObject(
          { code: 'validation', message: expect.stringMatching(message) },
        );
        expect(spawn).not.toHaveBeenCalled();
        expect(getRunById(db, run.id)).toMatchObject({
          status: 'pending',
          cost_cap_usd: run.cost_cap_usd,
        });
        expect(sumRunningCaps(db)).toBe(0);
        expect(
          db.prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?').pluck().get(run.id),
        ).toBe(0);
        expect(registry.has(run.id)).toBe(false);
      } finally {
        db.close();
      }
    },
  );

  it('refuses a stored cap that predates the per-call floor', async () => {
    const { db, run } = fixture('openai');
    try {
      db.prepare('UPDATE runs SET cost_cap_usd = 1 WHERE id = ?').run(run.id);
      await expect(
        startLaunch(db, run.id, { registry: new LaunchRegistry() }),
      ).rejects.toMatchObject({ code: 'validation' });
      expect(getRunById(db, run.id)?.status).toBe('pending');
    } finally {
      db.close();
    }
  });

  it('freezes a launch cap override that covers one call', async () => {
    const { db, run } = fixture('openai');
    try {
      let cap: number | undefined;
      vi.spyOn(supervisor, 'superviseStrictV2ConfiguredLaunch').mockImplementation(
        (_registry, _db, prepared) => {
          cap = prepared.snapshot.run.root.cost_cap_usd;
          throw new Error('captured');
        },
      );
      await expect(
        startLaunch(db, run.id, { registry: new LaunchRegistry(), capUsd: 15.31 }),
      ).rejects.toThrow('captured');
      expect(cap).toBe(15.31);
    } finally {
      db.close();
    }
  });

  it('ends a run whose first request cannot be prepared and releases its reservation', async () => {
    // A dossier larger than the frozen input-token limit fails preparation before any send.
    const { db, run } = fixture('openai', 'x'.repeat(320_000));
    const registry = new LaunchRegistry();
    try {
      useSourceWorker();
      const handle = await startLaunch(db, run.id, { registry });
      await expect(handle.done).resolves.toMatchObject({
        status: 'stopped',
        total_spend_usd: 0,
        error_message: expect.stringMatching(/could not be priced/),
      });
      expect(getRunById(db, run.id)?.status).toBe('stopped');
      expect(sumRunningCaps(db)).toBe(0);
      expect(
        db
          .prepare('SELECT count(*) FROM strict_v2_call_receipts WHERE root_id = ?')
          .pluck()
          .get(run.id),
      ).toBe(0);
      expect(registry.has(run.id)).toBe(false);
    } finally {
      db.close();
    }
  }, 30000);

  it('freezes a pricing window that still prices requests on the next UTC day', async () => {
    const { db, run } = fixture('openai');
    try {
      vi.setSystemTime(new Date('2026-11-14T23:30:00.000Z'));
      let snapshot: Parameters<typeof bindStrictPreparedHttpTransport>[0] | undefined;
      vi.spyOn(supervisor, 'superviseStrictV2ConfiguredLaunch').mockImplementation(
        (_registry, _db, prepared) => {
          snapshot = prepared.snapshot.run;
          throw new Error('captured');
        },
      );
      await expect(startLaunch(db, run.id, { registry: new LaunchRegistry() })).rejects.toThrow(
        'captured',
      );
      vi.setSystemTime(new Date('2026-11-15T00:30:00.000Z'));
      const transport = bindStrictPreparedHttpTransport(snapshot!, 'offline-test-key');
      const request = transport.prepare(
        { role: 'giudice', prompt: 'Decidi.', tier: 1 },
        { tokensPerByte: 1, framingTokens: 100 },
      );
      expect(request).toMatchObject({ date: '2026-11-15' });
      await transport.close();
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('does not fall back when startup is unavailable', async () => {
    const { db, run } = fixture('openai');
    try {
      vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(() => {
        throw new Error('unavailable');
      });
      await expect(startLaunch(db, run.id, { registry: new LaunchRegistry() })).rejects.toThrow(
        /acknowledgement unavailable/,
      );
      expect(getRunById(db, run.id)?.status).toBe('pending');
      expect(sumRunningCaps(db)).toBe(0);
    } finally {
      db.close();
    }
  });
});
