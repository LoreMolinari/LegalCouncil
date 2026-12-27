import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { findStrictV2Decision } from '../../src/db/strict-v2-decisions.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { challengeStrictV2Child } from '../../src/services/strict-v2-handshake.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const bootstrapWorker = fileURLToPath(
  new URL('../services/strict-v2-bootstrap-child-worker.ts', import.meta.url),
);
const raceWorker = fileURLToPath(
  new URL('./strict-v2-same-request-supervised-m6-worker.ts', import.meta.url),
);

function start(script: string, args: string[], env: NodeJS.ProcessEnv, ipc = false) {
  const child = spawn(process.execPath, [viteNode, script, ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe', ...(ipc ? ['ipc' as const] : [])],
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  void exit.catch(() => {});
  return { child, exit, output: () => ({ stdout, stderr }) };
}

async function waitFor(predicate: () => boolean, workers: ReturnType<typeof start>[]) {
  const deadline = Date.now() + 20000;
  while (!predicate()) {
    if (workers.some(({ child }) => child.exitCode !== null || child.signalCode !== null))
      throw new Error(
        `Worker exited before barrier: ${JSON.stringify(workers.map((w) => w.output()))}`,
      );
    if (Date.now() > deadline)
      throw new Error(`Barrier timed out: ${JSON.stringify(workers.map((w) => w.output()))}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('same-request supervised mock resume race', () => {
  it('commits one generation and executes it once for concurrent identical approvals', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-same-request-supervised-m6-'));
    const path = join(directory, 'history.sqlite');
    const preparedPath = join(directory, 'prepared.json');
    const approvalPath = join(directory, 'approval.json');
    const startPath = join(directory, 'start');
    const gatePath = join(directory, 'gate');
    const readyPaths = [join(directory, 'ready-1'), join(directory, 'ready-2')];
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
    for (const key of Object.keys(env))
      if (
        key.startsWith('LC_CONFIG_') ||
        key.startsWith('LC_MOCK_') ||
        /^(OPENAI|ANTHROPIC|LITELLM|GEMINI|MISTRAL)_/.test(key)
      )
        delete env[key];
    const { db, input } = strictV2InitialFixture(path);
    const workers: ReturnType<typeof start>[] = [];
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

      const initial = start(bootstrapWorker, [path, preparedPath, 'execute', '1'], env, true);
      workers.push(initial);
      await challengeStrictV2Child(initial.child, { rootId: 'root', generation: 1 });
      expect(await initial.exit, initial.output().stderr).toEqual({ code: 0, signal: null });
      const initialSuccesses = db
        .prepare(
          "SELECT call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .pluck()
        .all();
      expect(initialSuccesses.length).toBeGreaterThan(0);

      const contenders = readyPaths.map((readyPath) => {
        const worker = start(raceWorker, [path, readyPath, startPath, approvalPath], {
          ...env,
          LC_MOCK_TEST_GATE: gatePath,
        });
        workers.push(worker);
        return worker;
      });
      await waitFor(() => readyPaths.every(existsSync), contenders);
      const ready = readyPaths.map((readyPath) => JSON.parse(readFileSync(readyPath, 'utf8')));
      expect(new Set(ready.map((entry) => entry.pid)).size).toBe(2);
      expect(ready[0].token).toBe(ready[1].token);
      writeFileSync(
        approvalPath,
        JSON.stringify({
          requestId: 'same-request-m6',
          previewToken: ready[0].token,
          approvedCapUsd: 2,
          confirmCost: true,
          acknowledgeUncertainCharges: true,
        }),
      );
      writeFileSync(startPath, 'go');
      await waitFor(
        () => contenders.some((worker) => worker.output().stdout.includes('"status":"started"')),
        [],
      );
      const decision = findStrictV2Decision(db, 'root', 'same-request-m6');
      expect(decision).toMatchObject({ decision: 'accepted', code: 'accepted', generation: 2 });
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);

      writeFileSync(gatePath, 'release');
      const exits = await Promise.all(contenders.map((worker) => worker.exit));
      exits.forEach((exit, index) =>
        expect(exit, contenders[index].output().stderr).toEqual({ code: 0, signal: null }),
      );
      const results = contenders.map((worker) =>
        worker
          .output()
          .stdout.trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
      );
      const starts = results.map((lines) => lines[0]);
      expect(starts.filter((result) => result.status === 'started')).toHaveLength(1);
      expect(starts.filter((result) => result.status !== 'started')).toHaveLength(1);
      const other = starts.find((result) => result.status !== 'started');
      expect(['existing_unverified', 'outcome_unknown', 'refused']).toContain(other.status);
      if (other.status === 'existing_unverified') expect(other.decision).toEqual(decision);
      if (other.status === 'refused') expect(other.code).toBe('conflict');
      expect(results.find((lines) => lines[0].status === 'started')?.[1]).toMatchObject({
        done: { status: 'reservation_retained', reason: 'child_exited' },
      });

      const receipts = db
        .prepare('SELECT generation, phase, call_id FROM strict_v2_call_receipts ORDER BY rowid')
        .all() as { generation: number; phase: string; call_id: string }[];
      const dispatches = receipts.filter((receipt) => receipt.phase === 'dispatch');
      const successes = receipts.filter((receipt) => receipt.phase === 'success');
      expect(dispatches).toEqual(successes.map((receipt) => ({ ...receipt, phase: 'dispatch' })));
      expect(new Set(dispatches.map((receipt) => receipt.call_id)).size).toBe(dispatches.length);
      expect(successes.slice(0, initialSuccesses.length).map((receipt) => receipt.call_id)).toEqual(
        initialSuccesses,
      );
      expect(successes.some((receipt) => receipt.generation === 2)).toBe(true);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(successes.length);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(successes.length);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'resume'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_operation_receipts WHERE kind = 'resume'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      for (const { child } of workers)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(workers.map(({ exit }) => exit));
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60000);
});
