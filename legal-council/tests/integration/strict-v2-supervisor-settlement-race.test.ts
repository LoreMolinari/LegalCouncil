import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const supervisorScript = fileURLToPath(
  new URL('./strict-v2-supervisor-settlement-race-worker.ts', import.meta.url),
);
const launchScript = fileURLToPath(
  new URL('./strict-v2-settlement-launch-worker.ts', import.meta.url),
);

function startWorker(script: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [viteNode, script, ...args], { env, stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const result = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  return { child, result, output: () => ({ stdout, stderr }) };
}

async function waitFor(predicate: () => boolean, worker: ReturnType<typeof startWorker>) {
  const deadline = Date.now() + 15000;
  while (!predicate()) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(`Worker did not reach barrier: ${JSON.stringify(worker.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('supervised mock settlement crash racing a launch', () => {
  it('rolls back the supervisor release and refuses a waiting competing reservation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-supervisor-settlement-race-'));
    const path = join(directory, 'history.sqlite');
    const inputPath = join(directory, 'prepared.json');
    const ready = join(directory, 'ready');
    const start = join(directory, 'start');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
    for (const name of Object.keys(env)) {
      if (name.startsWith('LC_CONFIG_') || name.startsWith('LC_MOCK_')) delete env[name];
    }
    const workers: ReturnType<typeof startWorker>[] = [];
    let db: Database.Database | undefined;
    try {
      const fixture = strictV2InitialFixture(path);
      db = fixture.db;
      const snapshot = structuredClone(fixture.input.snapshot);
      Object.assign(snapshot.run.provider, {
        provider: 'mock',
        baseUrl: '',
        model: 'mock',
        credentialScope: '',
      });
      snapshot.pricing.inputUsdPerMillion = 0;
      snapshot.pricing.outputUsdPerMillion = 0;
      snapshot.run.pricing = { ...snapshot.pricing };
      const root = snapshot.run.root;
      const procedure = findProcedure('civil_ordinary');
      root.procedure_id = procedure.id;
      root.procedure_version = procedure.version;
      snapshot.run.procedure = procedure;
      snapshot.run.children[0] = { ...root, id: 'root-1' };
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
      setAppState(db, 'config.global_budget_usd', '2');
      setAppState(db, 'config.default_provider', 'mock');
      writeFileSync(
        inputPath,
        JSON.stringify({
          snapshot,
          checkpoints,
          expectedStoredCapUsd: root.cost_cap_usd,
        }),
      );
      db.close();
      db = undefined;

      const launchFixture = spawnSync(
        process.execPath,
        [viteNode, launchScript, path, 'fixture', ready, start],
        { env, encoding: 'utf8', timeout: 15000 },
      );
      expect(launchFixture.status, launchFixture.stderr).toBe(0);
      const contender = startWorker(launchScript, [path, 'launch', ready, start], env);
      workers.push(contender);
      await waitFor(() => existsSync(ready), contender);

      const supervisor = startWorker(supervisorScript, [path, inputPath], env);
      workers.push(supervisor);
      await waitFor(
        () => supervisor.output().stdout.includes('settlement-root-written\n'),
        supervisor,
      );
      expect(supervisor.output().stdout).toContain('startup {"status":"accepted"}');
      db = new Database(path, { fileMustExist: true, timeout: 0 });
      prepareStrictV2Writer(db);
      const attempt = db
        .prepare(
          `SELECT worker_pid, process_identity, handshake_nonce_id, state
           FROM strict_v2_attempts WHERE root_id = 'root'`,
        )
        .get() as {
        worker_pid: number;
        process_identity: string;
        handshake_nonce_id: string;
        state: string;
      };
      expect(attempt.state).toBe('drained');
      expect(attempt.worker_pid).not.toBe(supervisor.child.pid);
      expect(attempt.worker_pid).toBeGreaterThan(0);
      expect(attempt.process_identity).toBeTruthy();
      expect(attempt.handshake_nonce_id).toBeTruthy();
      expect(() => process.kill(attempt.worker_pid, 0)).toThrow();
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get('root')).toBe(
        'running',
      );
      expect(db.prepare('SELECT COUNT(*) FROM strict_v2_final_settlements').pluck().get()).toBe(0);
      expect(() => db!.exec('BEGIN IMMEDIATE')).toThrow(/database is locked/);
      db.close();
      db = undefined;
      writeFileSync(start, 'go');
      await waitFor(() => contender.output().stdout.includes('attempting\n'), contender);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(contender.child.exitCode).toBeNull();
      expect(contender.child.signalCode).toBeNull();

      expect(supervisor.child.kill('SIGKILL')).toBe(true);
      expect(await supervisor.result).toEqual({ code: null, signal: 'SIGKILL' });
      expect(await contender.result, contender.output().stderr).toEqual({ code: 1, signal: null });
      expect(contender.output().stderr).toMatch(/global budget exceeded/i);
      expect(contender.output().stdout).not.toContain('accepted');

      db = new Database(path, { fileMustExist: true });
      prepareStrictV2Writer(db);
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare('SELECT id, status FROM runs ORDER BY id').all()).toEqual([
        { id: 'other', status: 'pending' },
        { id: 'root', status: 'running' },
        { id: 'root-1', status: 'running' },
      ]);
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('drained');
      expect(db.prepare('SELECT COUNT(*) FROM strict_v2_final_settlements').pluck().get()).toBe(0);
      expect(
        db.prepare("SELECT COUNT(*) FROM strict_v2_roots WHERE root_id = 'other'").pluck().get(),
      ).toBe(0);
      const receipts = db
        .prepare('SELECT phase, call_id FROM strict_v2_call_receipts ORDER BY rowid')
        .all() as { phase: string; call_id: string }[];
      const dispatches = receipts.filter((receipt) => receipt.phase === 'dispatch');
      const successes = receipts.filter((receipt) => receipt.phase === 'success');
      expect(dispatches.length).toBeGreaterThan(0);
      expect(dispatches.map((receipt) => receipt.call_id)).toEqual(
        successes.map((receipt) => receipt.call_id),
      );
      expect(db.prepare('SELECT COUNT(*) FROM transcripts').pluck().get()).toBe(successes.length);
      expect(db.prepare('SELECT COUNT(*) FROM cost_events').pluck().get()).toBe(successes.length);
      expect(db.prepare('SELECT COUNT(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(
        db
          .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision')
          .pluck()
          .all(),
      ).toContain('drain');
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      for (const { child } of workers)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(workers.map(({ result }) => result));
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);
});
