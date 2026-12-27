import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { applyMigrations } from '../../src/db/migrations.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { createRunRecord } from '../../src/services/run-estimate.js';
import { setConfigValue } from '../../src/services/settings.js';
import { prepareStrictV2ConfiguredLaunch } from '../../src/services/strict-v2-configured-preparation.js';
import { superviseStrictV2ConfiguredLaunch } from '../../src/services/strict-v2-configured-supervisor.js';
import {
  startStrictV2Child,
  strictV2StartupAcknowledgement,
  strictV2StartupWithAcknowledgement,
} from '../../src/services/strict-v2-startup-protocol.js';
import * as workspace from '../../src/services/workspace.js';

const directory = mkdtempSync(join(tmpdir(), 'lc-configured-offline-'));
process.env.HOME = directory;
process.env.OPENAI_API_KEY = 'sk-configured-offline-test';
delete process.env.LC_CONFIG_DEFAULT_PROVIDER;
delete process.env.LC_CONFIG_DEFAULT_MODEL;
delete process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
const path = join(directory, 'launch.db');
const db = new Database(path);
db.pragma('journal_mode = WAL');
prepareStrictV2Writer(db);
applyMigrations(db);

try {
  workspace.createCaseRecord(db, {
    id: 'configured-offline-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  workspace.uploadDocument(db, 'configured-offline-case', {
    filename: 'atto.txt',
    data: Buffer.from('Il convenuto non ha pagato le fatture.'),
    side: 'attore',
    classification: 'claim',
  });
  await workspace.draftDossierLocally(db, 'configured-offline-case');
  workspace.finalizeCaseDossier(db, 'configured-offline-case');
  setConfigValue(db, 'default_provider', 'openai');
  setConfigValue(db, 'default_model', 'gpt-6-astra');
  setConfigValue(db, 'global_budget_usd', '100');
  const run = createRunRecord(db, 'configured-offline-case', {
    procedureId: 'civil_ordinary',
    nRuns: 1,
    capUsd: 0.000001,
  });
  const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, new LaunchRegistry(), {
    validThrough: new Date().toISOString().slice(0, 10),
    maxInputTokens: 300_000,
  });
  const registry = new LaunchRegistry();
  process.env.OPENAI_API_KEY = 'sk-changed';
  assert.throws(
    () =>
      superviseStrictV2ConfiguredLaunch(registry, db, prepared, {
        tokensPerByte: 1,
        framingTokens: 100,
      }),
    /credential/,
  );
  process.env.OPENAI_API_KEY = 'sk-configured-offline-test';
  const stopped = superviseStrictV2ConfiguredLaunch(registry, db, prepared, {
    tokensPerByte: 1,
    framingTokens: 100,
  });
  stopped.stop();
  assert.deepEqual(await stopped.startup, { status: 'unknown' });
  assert.deepEqual(await stopped.done, { status: 'reservation_retained', reason: 'stopped' });
  assert.equal(db.prepare('SELECT count(*) FROM strict_v2_roots').pluck().get(), 0);
  assert.equal(registry.has(run.id), false);
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
      fileURLToPath(new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url)),
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  try {
    const evidence = await startStrictV2Child(
      child,
      { failed: false, exited: false, stopRequested: false },
      strictV2StartupWithAcknowledgement({
        databasePath: path,
        configured: prepared,
        inputBound: { tokensPerByte: 1, framingTokens: 100 },
      }),
      { rootId: run.id, generation: 1 },
      5000,
    );
    child.send({ protocol: 'legal-council-strict-v2-stop-1', kind: 'start' });
    assert.deepEqual(await strictV2StartupAcknowledgement(evidence), { status: 'accepted' });
    assert.deepEqual(await exit, { code: 1, signal: null });
    assert.equal(sumRunningCaps(db), 0.000001);
    assert.equal(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get(), 0);
    assert.equal(db.prepare('SELECT count(*) FROM transcripts').pluck().get(), 0);
    console.log('Configured IPC child retained reservation without dispatch');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
} finally {
  db.close();
  rmSync(directory, { recursive: true, force: true });
}
