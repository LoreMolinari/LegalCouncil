import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { createRunRecord } from '../../src/services/run-estimate.js';
import { setConfigValue } from '../../src/services/settings.js';
import { prepareStrictV2ConfiguredLaunch } from '../../src/services/strict-v2-configured-preparation.js';
import { challengeStrictV2Child } from '../../src/services/strict-v2-handshake.js';
import * as workspace from '../../src/services/workspace.js';

const directories: string[] = [];
const key = 'sk-configured-child-test';

async function fixture(cap: number) {
  const directory = mkdtempSync(join(tmpdir(), 'lc-configured-child-'));
  directories.push(directory);
  const path = join(directory, 'launch.db');
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  prepareStrictV2Writer(db);
  applyMigrations(db);
  workspace.createCaseRecord(db, {
    id: 'configured-child-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  workspace.uploadDocument(db, 'configured-child-case', {
    filename: 'atto.txt',
    data: Buffer.from('Il convenuto non ha pagato le fatture.'),
    side: 'attore',
    classification: 'claim',
  });
  await workspace.draftDossierLocally(db, 'configured-child-case');
  workspace.finalizeCaseDossier(db, 'configured-child-case');
  setConfigValue(db, 'default_provider', 'openai');
  setConfigValue(db, 'default_model', 'gpt-6-astra');
  setConfigValue(db, 'global_budget_usd', '100');
  vi.stubEnv('OPENAI_API_KEY', key);
  const run = createRunRecord(db, 'configured-child-case', {
    procedureId: 'civil_ordinary',
    nRuns: 1,
  });
  // A stored cap below one per-call bound, as recorded before creation refused one.
  db.prepare('UPDATE runs SET cost_cap_usd = ? WHERE id = ?').run(cap, run.id);
  const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, new LaunchRegistry(), {
    validThrough: new Date().toISOString().slice(0, 10),
    maxInputTokens: 300_000,
  });
  const inputPath = join(directory, 'input.json');
  writeFileSync(inputPath, JSON.stringify(prepared));
  return { db, path, inputPath, rootId: run.id };
}

async function runChild(data: Awaited<ReturnType<typeof fixture>>, mode: 'stop' | 'cap') {
  const env: NodeJS.ProcessEnv = { ...process.env, OPENAI_API_KEY: key };
  delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
  delete env.LC_CONFIG_DEFAULT_PROVIDER;
  delete env.LC_CONFIG_DEFAULT_MODEL;
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
      fileURLToPath(new URL('./strict-v2-owned-configured-lifecycle-worker.ts', import.meta.url)),
      data.path,
      data.inputPath,
      mode,
    ],
    { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  const result = new Promise<unknown>((resolve, reject) => {
    child.on('message', (message: unknown) => {
      if (message && typeof message === 'object' && 'result' in message) resolve(message);
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Child exited without lifecycle result')));
  });
  try {
    const evidence = await challengeStrictV2Child(child, { rootId: data.rootId, generation: 1 });
    return { evidence, result: await result };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('owned configured child lifecycle', () => {
  it('reserves under the handshaken child and drains a stop without dispatch or settlement', async () => {
    const data = await fixture(2);
    try {
      const { evidence, result } = await runChild(data, 'stop');
      expect(result).toEqual({ result: 'stopped' });
      expect(
        data.db
          .prepare(
            'SELECT worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts',
          )
          .get(),
      ).toEqual({
        worker_pid: evidence.pid,
        process_identity: evidence.processIdentity,
        handshake_nonce_id: evidence.handshakeId,
        state: 'drained',
      });
      expect(sumRunningCaps(data.db)).toBe(2);
      expect(data.db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      const claim = claimStrictV2Execution(data.db, data.rootId);
      claim.release();
    } finally {
      data.db.close();
    }
  }, 15000);

  it('blocks a prepared call over the cap before network and retains the reservation', async () => {
    const data = await fixture(0.000001);
    try {
      const { result } = await runChild(data, 'cap');
      expect(result).toEqual({ result: 'stopped_at_cap' });
      expect(data.db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('drained');
      expect(data.db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      expect(data.db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(0);
      expect(sumRunningCaps(data.db)).toBe(0.000001);
    } finally {
      data.db.close();
    }
  }, 15000);
});
