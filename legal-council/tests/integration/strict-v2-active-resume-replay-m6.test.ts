import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { previewResume } from '../../src/services/run-resume.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { challengeStrictV2Child } from '../../src/services/strict-v2-handshake.js';
import { previewExperimentalMockResume } from '../../src/services/strict-v2-resume-integration.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const bootstrapScript = fileURLToPath(
  new URL('../services/strict-v2-bootstrap-child-worker.ts', import.meta.url),
);
const replayScript = fileURLToPath(
  new URL('./strict-v2-active-resume-replay-m6-worker.ts', import.meta.url),
);

function start(script: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [viteNode, script, ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  void exit.catch(() => {});
  return { child, exit, output: () => ({ stdout, stderr }) };
}

async function waitFor(predicate: () => boolean, worker: ReturnType<typeof start>) {
  const deadline = Date.now() + 20000;
  while (!predicate()) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(`Worker did not reach barrier: ${JSON.stringify(worker.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('active supervised mock resume replay', () => {
  it('returns evidence for exact retries without starting another worker', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-active-resume-replay-'));
    const path = join(directory, 'history.sqlite');
    const preparedPath = join(directory, 'prepared.json');
    const approvalPath = join(directory, 'approval.json');
    const gatePath = join(directory, 'gate');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
    for (const key of Object.keys(env))
      if (
        key.startsWith('LC_CONFIG_') ||
        key.startsWith('LC_MOCK_') ||
        /^(OPENAI|ANTHROPIC|LITELLM|GEMINI|MISTRAL)_/.test(key)
      )
        delete env[key];
    const { db, input } = strictV2InitialFixture(path);
    const processes: ReturnType<typeof start>[] = [];
    let initial: ChildProcess | undefined;
    try {
      const snapshot = structuredClone(input.snapshot);
      const root = snapshot.run.root;
      const procedure = findProcedure('civil_ordinary');
      root.procedure_id = procedure.id;
      root.procedure_version = procedure.version;
      snapshot.run.procedure = procedure;
      snapshot.run.children[0] = { ...root, id: 'root-1' };
      Object.assign(snapshot.run.provider, {
        provider: 'mock',
        model: 'mock',
        baseUrl: '',
        credentialScope: '',
      });
      snapshot.pricing.inputUsdPerMillion = 0;
      snapshot.pricing.outputUsdPerMillion = 0;
      snapshot.run.pricing = { ...snapshot.pricing };
      const machine = createMachineState(procedure, root.profile, root.axes);
      machine.status = 'running';
      const checkpoints = [
        {
          version: 1,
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
      setAppState(db, 'config.global_budget_usd', '2');
      setAppState(db, 'config.default_provider', 'mock');
      writeFileSync(preparedPath, JSON.stringify({ snapshot, checkpoints }));
      initial = spawn(
        process.execPath,
        [viteNode, bootstrapScript, path, preparedPath, 'execute', '1'],
        { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
      );
      const initialExit = once(initial, 'exit');
      await challengeStrictV2Child(initial, { rootId: 'root', generation: 1 });
      expect(await initialExit).toEqual([0, null]);

      const preview = previewExperimentalMockResume(db, 'root');
      expect(preview).toMatchObject({ eligible: true, generation: 2, lifetimeCapUsd: 2 });
      writeFileSync(
        approvalPath,
        JSON.stringify({
          requestId: 'same-request',
          previewToken: preview.previewToken,
          approvedCapUsd: 2,
          confirmCost: true,
          acknowledgeUncertainCharges: true,
        }),
      );
      const owner = start(replayScript, [path, approvalPath, 'owner'], {
        ...env,
        LC_MOCK_TEST_GATE: gatePath,
      });
      processes.push(owner);
      await waitFor(() => owner.output().stdout.includes('"status":"started"'), owner);
      await waitFor(
        () =>
          db
            .prepare(
              "SELECT count(*) FROM strict_v2_call_receipts WHERE generation = 2 AND phase = 'dispatch'",
            )
            .pluck()
            .get() === 2,
        owner,
      );
      const attempt = db
        .prepare(
          'SELECT generation, worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts WHERE generation = 2',
        )
        .get();
      expect(attempt).toMatchObject({ generation: 2, state: 'active' });
      expect(sumRunningCaps(db)).toBe(2);

      const retries = ['replay', 'replay', 'conflict'].map((mode) => {
        const worker = start(replayScript, [path, approvalPath, mode], env);
        processes.push(worker);
        return worker;
      });
      const exits = await Promise.all(retries.map((worker) => worker.exit));
      exits.forEach((exit, index) =>
        expect(exit, retries[index].output().stderr).toEqual({ code: 0, signal: null }),
      );
      const responses = retries.map((worker) => JSON.parse(worker.output().stdout.trim()));
      for (const response of responses.slice(0, 2))
        expect(response).toMatchObject({
          status: 'existing_unverified',
          decision: { decision: 'accepted', generation: 2 },
        });
      expect(responses[2]).toEqual({ status: 'refused', code: 'conflict' });
      expect(
        db
          .prepare(
            'SELECT generation, worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts WHERE generation = 2',
          )
          .get(),
      ).toEqual(attempt);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(1);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_operation_receipts WHERE kind = 'resume'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(sumRunningCaps(db)).toBe(2);
      expect(previewResume(db, 'root').eligible).toBe(false);

      writeFileSync(gatePath, 'release');
      expect(await owner.exit, owner.output().stderr).toEqual({ code: 0, signal: null });
      expect(owner.output().stdout).toContain('"reason":"child_exited"');
      const receipts = db
        .prepare('SELECT generation, phase, call_id FROM strict_v2_call_receipts ORDER BY rowid')
        .all() as { generation: number; phase: string; call_id: string }[];
      const dispatches = receipts.filter((receipt) => receipt.phase === 'dispatch');
      const successes = receipts.filter((receipt) => receipt.phase === 'success');
      expect(dispatches).toEqual(successes.map((receipt) => ({ ...receipt, phase: 'dispatch' })));
      expect(new Set(dispatches.map((receipt) => receipt.call_id)).size).toBe(dispatches.length);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(successes.length);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(successes.length);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      if (initial && initial.exitCode === null && initial.signalCode === null) {
        const exited = once(initial, 'exit');
        initial.kill('SIGKILL');
        await exited;
      }
      for (const { child } of processes)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(processes.map(({ exit }) => exit));
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 45000);
});
