import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import { save } from '../../src/engine/strict-worker-state.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(new URL('./strict-v2-mixed-budget-worker.ts', import.meta.url));
const compatibility = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;

function startWorker(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [viteNode, workerPath, ...args], { env, stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const result = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  return { child, result, output: () => ({ stdout, stderr }) };
}

async function waitFor(path: string, worker: ReturnType<typeof startWorker>) {
  const deadline = Date.now() + 15000;
  while (!existsSync(path)) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(`Worker did not reach barrier: ${JSON.stringify(worker.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('experimental launch-first budget contention', () => {
  it('refuses a stale errored-root resume after a competing launch reserves the budget', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-launch-first-budget-m6-'));
    const path = join(directory, 'history.db');
    const inputPath = join(directory, 'launch.json');
    const locked = join(directory, 'locked');
    const release = join(directory, 'release');
    const workers: ReturnType<typeof startWorker>[] = [];
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
    for (const key of Object.keys(env))
      if (key.startsWith('LC_CONFIG_') || key.startsWith('LC_MOCK_')) delete env[key];
    const { db, input } = strictV2InitialFixture(path);
    try {
      publishAcceptedActorHistory(db, input);
      setAppState(db, 'config.global_budget_usd', '3');
      const token = previewStrictV2(
        db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
      ).previewToken;
      const snapshot = structuredClone(input.snapshot);
      snapshot.run.root.id = 'other';
      snapshot.run.children[0] = { ...snapshot.run.root, id: 'other-1' };
      const machine = createMachineState(snapshot.run.procedure, snapshot.run.root.profile, []);
      machine.status = 'running';
      const root = snapshot.run.root;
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
      const dossier = snapshot.run.dossier;
      db.prepare(
        'INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized) VALUES (?, ?, ?, ?, ?, 1)',
      ).run(dossier.id, dossier.case_id, dossier.facts, dossier.issues, dossier.timeline);
      writeFileSync(
        inputPath,
        JSON.stringify({
          snapshot,
          checkpoints: [
            {
              version: 1,
              childId: 'other-1',
              revision: 1,
              machine: save(machine, 0),
              openTurn: null,
              terminal: null,
            },
          ],
          owner: { pid: process.pid, processIdentity: 'launch-owner', handshakeId: 'launch-nonce' },
        }),
      );
      expect(sumRunningCaps(db)).toBe(0);
      db.close();

      workers.push(
        startWorker(
          [path, 'launch', inputPath, token, '3', join(directory, 'launch-ready'), locked, release],
          env,
        ),
      );
      await waitFor(locked, workers[0]);
      workers.push(
        startWorker(
          [path, 'resume', inputPath, token, '3', join(directory, 'resume-ready'), '-', '-'],
          env,
        ),
      );
      await waitFor(join(directory, 'resume-ready'), workers[1]);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(workers[1].child.exitCode).toBeNull();
      writeFileSync(release, 'go');
      const exits = await Promise.all(workers.map((worker) => worker.result));
      exits.forEach((exit, index) =>
        expect(exit, workers[index].output().stderr).toEqual({ code: 0, signal: null }),
      );
      expect(JSON.parse(workers[1].output().stdout)).toMatchObject({
        replayed: false,
        receipt: { decision: 'rejected', code: 'stale_preview', generation: null },
      });

      const reopened = new Database(path);
      try {
        expect(sumRunningCaps(reopened)).toBe(2);
        expect(reopened.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
          'errored',
        );
        expect(reopened.prepare("SELECT status FROM runs WHERE id = 'other'").pluck().get()).toBe(
          'running',
        );
        expect(
          reopened
            .prepare("SELECT generation, state FROM strict_v2_attempts WHERE root_id = 'root'")
            .all(),
        ).toEqual([{ generation: 1, state: 'drained' }]);
        expect(
          reopened
            .prepare(
              "SELECT count(*) FROM strict_v2_journal WHERE root_id = 'root' AND operation_type = 'resume'",
            )
            .pluck()
            .get(),
        ).toBe(0);
        expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(reopened.pragma('foreign_key_check')).toEqual([]);
      } finally {
        reopened.close();
      }
    } finally {
      for (const { child } of workers)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(workers.map(({ result }) => result));
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);
});
