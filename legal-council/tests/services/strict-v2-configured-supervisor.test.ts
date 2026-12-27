import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { createRunRecord } from '../../src/services/run-estimate.js';
import { setConfigValue } from '../../src/services/settings.js';
import { prepareStrictV2ConfiguredLaunch } from '../../src/services/strict-v2-configured-preparation.js';
import { superviseStrictV2ConfiguredLaunch } from '../../src/services/strict-v2-configured-supervisor.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import * as workspace from '../../src/services/workspace.js';

const directories: string[] = [];
const key = 'sk-configured-supervisor-test';

async function fixture(cap: number) {
  const directory = mkdtempSync(join(tmpdir(), 'lc-configured-supervisor-'));
  directories.push(directory);
  const db = new Database(join(directory, 'launch.db'));
  db.pragma('journal_mode = WAL');
  prepareStrictV2Writer(db);
  applyMigrations(db);
  workspace.createCaseRecord(db, {
    id: 'configured-supervisor-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  workspace.uploadDocument(db, 'configured-supervisor-case', {
    filename: 'atto.txt',
    data: Buffer.from('Il convenuto non ha pagato le fatture.'),
    side: 'attore',
    classification: 'claim',
  });
  await workspace.draftDossierLocally(db, 'configured-supervisor-case');
  workspace.finalizeCaseDossier(db, 'configured-supervisor-case');
  setConfigValue(db, 'default_provider', 'openai');
  setConfigValue(db, 'default_model', 'gpt-6-astra');
  setConfigValue(db, 'global_budget_usd', '100');
  vi.stubEnv('OPENAI_API_KEY', key);
  const run = createRunRecord(db, 'configured-supervisor-case', {
    procedureId: 'civil_ordinary',
    nRuns: 1,
  });
  // A stored cap below one per-call bound, as recorded before creation refused one.
  db.prepare('UPDATE runs SET cost_cap_usd = ? WHERE id = ?').run(cap, run.id);
  const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, new LaunchRegistry(), {
    validThrough: new Date().toISOString().slice(0, 10),
    maxInputTokens: 300_000,
  });
  return { db, prepared, rootId: run.id };
}

function useSourceChild() {
  const spawnWorker = exitWorker.spawnStrictV2HandshakenExitWorker;
  vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(
    (binding, command, _args, options, timeout, startup, gated, graceful) =>
      spawnWorker(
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

describe('experimental configured supervisor', () => {
  it('acknowledges a transactional budget refusal without reserving evidence', async () => {
    const data = await fixture(2);
    useSourceChild();
    try {
      setConfigValue(data.db, 'global_budget_usd', '1');
      const launch = superviseStrictV2ConfiguredLaunch(
        new LaunchRegistry(),
        data.db,
        data.prepared,
        { tokensPerByte: 1, framingTokens: 100 },
      );
      expect(await launch.startup).toEqual({ status: 'rejected', code: 'budget_exceeded' });
      await launch.done;
      expect(sumRunningCaps(data.db)).toBe(0);
      expect(data.db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(data.rootId)).toBe(
        'pending',
      );
      for (const table of [
        'strict_v2_roots',
        'strict_v2_attempts',
        'strict_v2_checkpoints',
        'strict_v2_journal',
        'strict_v2_operation_receipts',
      ]) {
        expect(
          data.db
            .prepare(`SELECT count(*) FROM ${table} WHERE root_id = ?`)
            .pluck()
            .get(data.rootId),
        ).toBe(0);
      }
      expect(
        data.db
          .prepare('SELECT count(*) FROM runs WHERE parent_run_id = ?')
          .pluck()
          .get(data.rootId),
      ).toBe(0);
    } finally {
      data.db.close();
    }
  }, 20000);

  it('settles a proven cap refusal without dispatching a bounded call', async () => {
    const data = await fixture(0.000001);
    useSourceChild();
    try {
      const registry = new LaunchRegistry();
      const launch = superviseStrictV2ConfiguredLaunch(registry, data.db, data.prepared, {
        tokensPerByte: 1,
        framingTokens: 100,
      });
      expect(registry.has(data.rootId)).toBe(true);
      expect(await launch.startup).toEqual({ status: 'accepted' });
      expect(await launch.done).toEqual({
        status: 'settled',
        workerStatus: 'stopped_at_cap',
        spendUsd: 0,
      });
      expect(registry.has(data.rootId)).toBe(false);
      expect(sumRunningCaps(data.db)).toBe(0);
      expect(data.db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      expect(data.db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(0);
      expect(
        data.db
          .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'cap_refusal'")
          .pluck()
          .get(),
      ).toBe(1);
    } finally {
      data.db.close();
    }
  }, 20000);

  it('refuses changed credentials and a stopped launch before starting a child', async () => {
    const data = await fixture(2);
    useSourceChild();
    try {
      const registry = new LaunchRegistry();
      vi.stubEnv('OPENAI_API_KEY', 'sk-changed');
      expect(() =>
        superviseStrictV2ConfiguredLaunch(registry, data.db, data.prepared, {
          tokensPerByte: 1,
          framingTokens: 100,
        }),
      ).toThrow(/credential/);
      vi.stubEnv('OPENAI_API_KEY', key);
      const launch = superviseStrictV2ConfiguredLaunch(registry, data.db, data.prepared, {
        tokensPerByte: 1,
        framingTokens: 100,
      });
      launch.stop();
      expect(await launch.startup).toEqual({ status: 'unknown' });
      expect(await launch.done).toEqual({ status: 'reservation_retained', reason: 'stopped' });
      expect(data.db.prepare('SELECT count(*) FROM strict_v2_roots').pluck().get()).toBe(0);
      expect(sumRunningCaps(data.db)).toBe(0);
      expect(exitWorker.spawnStrictV2HandshakenExitWorker).not.toHaveBeenCalled();
    } finally {
      data.db.close();
    }
  });
});
