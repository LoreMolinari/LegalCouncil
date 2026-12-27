import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { challengeStrictV2Child } from '../../src/services/strict-v2-handshake.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const directories: string[] = [];

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'lc-owned-budget-'));
  directories.push(directory);
  const path = join(directory, 'launch.db');
  const { db, input } = strictV2InitialFixture(path);
  const snapshot = structuredClone(input.snapshot);
  const root = snapshot.run.root;
  const procedure = findProcedure('civil_ordinary');
  root.procedure_id = procedure.id;
  root.procedure_version = procedure.version;
  snapshot.run.procedure = procedure;
  snapshot.run.children[0] = { ...root, id: 'root-1' };
  snapshot.run.provider = {
    ...snapshot.run.provider,
    provider: 'mock',
    model: 'mock',
    baseUrl: '',
    credentialScope: '',
  };
  snapshot.pricing.inputUsdPerMillion = 0;
  snapshot.pricing.outputUsdPerMillion = 0;
  snapshot.run.pricing = { ...snapshot.pricing };
  const machine = createMachineState(procedure, root.profile, root.axes);
  machine.status = 'running';
  const checkpoints = [
    {
      version: 1 as const,
      childId: 'root-1',
      revision: 1,
      machine: save(machine, 0),
      openTurn: null,
      terminal: null,
    },
  ];
  db.exec("DELETE FROM runs WHERE id IN ('child', 'root')");
  db.prepare(
    `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
      profile_json, cost_estimate_usd, cost_cap_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    root.id,
    root.case_id,
    root.procedure_id,
    String(root.procedure_version),
    root.n_runs,
    canonicalJson(root.axes),
    canonicalJson(root.profile),
    root.cost_estimate_usd,
    root.cost_cap_usd,
  );
  db.prepare(
    'INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized) VALUES (?, ?, ?, ?, ?, 1)',
  ).run(
    snapshot.run.dossier.id,
    root.case_id,
    snapshot.run.dossier.facts,
    snapshot.run.dossier.issues,
    snapshot.run.dossier.timeline,
  );
  setAppState(db, 'config.default_provider', 'mock');
  const inputPath = join(directory, 'input.json');
  writeFileSync(inputPath, JSON.stringify({ snapshot, checkpoints, expectedStoredCapUsd: 2 }));
  return { db, path, inputPath };
}

async function reserve(data: ReturnType<typeof fixture>) {
  const env = { ...process.env };
  delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
  delete env.LC_CONFIG_DEFAULT_PROVIDER;
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
      fileURLToPath(new URL('./strict-v2-owned-mock-bootstrap-worker.ts', import.meta.url)),
      data.path,
      data.inputPath,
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
    child.once('exit', () => reject(new Error('Child exited without reservation result')));
  });
  try {
    await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
    return await result;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('owned mock bootstrap budget mapping', () => {
  it('maps an over-budget reservation to the stable service code without writes', async () => {
    const data = fixture();
    try {
      setAppState(data.db, 'config.global_budget_usd', '1');
      expect(await reserve(data)).toMatchObject({ result: 'refused', code: 'budget_exceeded' });
      expect(data.db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
        'pending',
      );
      expect(sumRunningCaps(data.db)).toBe(0);
      expect(data.db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
      expect(
        data.db.prepare("SELECT count(*) FROM runs WHERE parent_run_id = 'root'").pluck().get(),
      ).toBe(0);
    } finally {
      data.db.close();
    }
  }, 15000);

  it('counts other running root caps and admits the exact budget boundary', async () => {
    const data = fixture();
    try {
      data.db.exec(
        "INSERT INTO runs (id, case_id, status, cost_cap_usd) VALUES ('other', 'case', 'running', 1)",
      );
      setAppState(data.db, 'config.global_budget_usd', '3');
      expect(await reserve(data)).toEqual({ result: 'committed' });
      expect(sumRunningCaps(data.db)).toBe(3);
      expect(data.db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
    } finally {
      data.db.close();
    }
  }, 15000);

  it('refuses when existing root reservations exhaust the remaining budget', async () => {
    const data = fixture();
    try {
      data.db.exec(
        "INSERT INTO runs (id, case_id, status, cost_cap_usd) VALUES ('other', 'case', 'running', 1)",
      );
      setAppState(data.db, 'config.global_budget_usd', '2');
      expect(await reserve(data)).toMatchObject({ result: 'refused', code: 'budget_exceeded' });
      expect(sumRunningCaps(data.db)).toBe(1);
      expect(data.db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
        'pending',
      );
      expect(data.db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
    } finally {
      data.db.close();
    }
  }, 15000);

  it('does not disguise invalid budget settings as an exceeded budget', async () => {
    const data = fixture();
    try {
      setAppState(data.db, 'config.global_budget_usd', 'invalid');
      expect(await reserve(data)).toMatchObject({ result: 'refused', code: 'validation' });
      expect(sumRunningCaps(data.db)).toBe(0);
      expect(data.db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
    } finally {
      data.db.close();
    }
  }, 15000);
});
