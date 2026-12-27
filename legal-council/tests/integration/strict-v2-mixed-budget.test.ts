import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/runs.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import { save } from '../../src/engine/strict-worker-state.js';
import {
  adaptVerifiedStrictV2GenerationHistory,
  createStrictV2WorkerStore,
} from '../../src/services/strict-v2-experimental.js';
import { runStrictV2WithLifecycleDrain } from '../../src/services/strict-v2-lifecycle-drain.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const workerPath = fileURLToPath(new URL('./strict-v2-mixed-budget-worker.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: '',
};

async function fixture(path: string, inputPath: string): Promise<string> {
  const { db, input } = strictV2InitialFixture(path);
  try {
    Object.assign(input.snapshot.run.provider, {
      provider: 'mock',
      baseUrl: '',
      model: 'mock',
      credentialScope: '',
    });
    input.snapshot.pricing.inputUsdPerMillion = 0;
    input.snapshot.pricing.outputUsdPerMillion = 0;
    input.snapshot.run.pricing = { ...input.snapshot.pricing };
    input.snapshot.run.procedure.phases[0].turns.push({ actor: 'a', act: 'reply', when: 'true' });
    const machine = createMachineState(
      input.snapshot.run.procedure,
      input.snapshot.run.root.profile,
      [],
    );
    machine.status = 'running';
    input.checkpoints[0].machine = save(machine, 0);
    strictV2Write(db, () => createStrictV2InitialHistory(db, input));
    const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
    const store = createStrictV2WorkerStore(
      {
        db,
        generation: 1,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
      },
      compatibility,
      owner,
    );
    expect(
      await runStrictV2WithLifecycleDrain(db, {
        ...store,
        owner,
        lease: { rootId: 'root', epoch: 1 },
        trusted: {
          validate: () => {
            adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility);
            return true;
          },
        },
        interruptAfterCheckpoint: (checkpoint) => checkpoint.machine.turnsTaken === 1,
      }),
    ).toMatchObject({ status: 'interrupted' });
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
    const launchMachine = createMachineState(snapshot.run.procedure, snapshot.run.root.profile, []);
    launchMachine.status = 'running';
    const checkpoints = [
      {
        version: 1,
        childId: 'other-1',
        revision: 1,
        machine: save(launchMachine, 0),
        openTurn: null,
        terminal: null,
      },
    ];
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
        checkpoints,
        owner: { pid: process.pid, processIdentity: 'launch-owner', handshakeId: 'launch-nonce' },
      }),
    );
    expect(sumRunningCaps(db)).toBe(2);
    return token;
  } finally {
    db.close();
  }
}

function startWorker(args: string[]) {
  const child = spawn(process.execPath, [viteNodePath, workerPath, ...args], { stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const result = new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    },
  );
  return { child, result, output: () => ({ stdout, stderr }) };
}

async function waitFor(path: string, worker: ReturnType<typeof startWorker>): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!existsSync(path)) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(`Worker did not reach ${path}: ${JSON.stringify(worker.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('experimental mixed launch and retained admission budget', () => {
  it.each([
    { first: 'launch', budget: 4, launchSucceeds: true },
    { first: 'resume', budget: 4, launchSucceeds: true },
    { first: 'resume', budget: 3, launchSucceeds: false },
  ])(
    'serializes $first first at budget $budget',
    async ({ first, budget, launchSucceeds }) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-mixed-budget-'));
      const path = join(directory, 'history.db');
      const inputPath = join(directory, 'launch.json');
      const locked = join(directory, 'locked');
      const release = join(directory, 'release');
      const workers: ReturnType<typeof startWorker>[] = [];
      try {
        const token = await fixture(path, inputPath);
        const second = first === 'launch' ? 'resume' : 'launch';
        const readyFirst = join(directory, 'ready-first');
        const readySecond = join(directory, 'ready-second');
        workers.push(
          startWorker([path, first, inputPath, token, String(budget), readyFirst, locked, release]),
        );
        await waitFor(locked, workers[0]);
        workers.push(
          startWorker([path, second, inputPath, token, String(budget), readySecond, '-', '-']),
        );
        await waitFor(readySecond, workers[1]);
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(workers[1].child.exitCode).toBeNull();
        writeFileSync(release, 'go');
        const results = await Promise.all(workers.map((worker) => worker.result));
        const launch = results[first === 'launch' ? 0 : 1];
        const resume = results[first === 'resume' ? 0 : 1];
        expect(resume.code, resume.stderr).toBe(0);
        expect(JSON.parse(resume.stdout)).toMatchObject({
          replayed: false,
          receipt: { decision: 'accepted', generation: 2 },
        });
        expect(launch.code, launch.stderr).toBe(launchSucceeds ? 0 : 1);
        if (!launchSucceeds) expect(launch.stderr).toMatch(/budget exceeded/i);

        const db = new Database(path);
        try {
          expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
          expect(db.pragma('foreign_key_check')).toEqual([]);
          expect(sumRunningCaps(db)).toBe(launchSucceeds ? 4 : 2);
          expect(
            db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get(),
          ).toEqual({
            status: 'running',
            cost_cap_usd: 2,
          });
          expect(db.prepare("SELECT status FROM runs WHERE id = 'other'").pluck().get()).toBe(
            launchSucceeds ? 'running' : 'pending',
          );
          expect(
            db.prepare("SELECT count(*) FROM runs WHERE parent_run_id = 'other'").pluck().get(),
          ).toBe(launchSucceeds ? 1 : 0);
          expect(
            db
              .prepare("SELECT count(*) FROM strict_v2_roots WHERE root_id = 'other'")
              .pluck()
              .get(),
          ).toBe(launchSucceeds ? 1 : 0);
          expect(
            db
              .prepare(
                "SELECT generation, state FROM strict_v2_attempts WHERE root_id = 'root' ORDER BY generation",
              )
              .all(),
          ).toEqual([
            { generation: 1, state: 'drained' },
            { generation: 2, state: 'active' },
          ]);
          expect(
            db
              .prepare("SELECT count(*) FROM strict_v2_resume_decisions WHERE root_id = 'root'")
              .pluck()
              .get(),
          ).toBe(1);
        } finally {
          db.close();
        }
      } finally {
        for (const worker of workers)
          if (worker.child.exitCode === null && worker.child.signalCode === null)
            worker.child.kill('SIGKILL');
        await Promise.allSettled(workers.map((worker) => worker.result));
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
