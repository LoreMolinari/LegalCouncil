import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { previewResume } from '../../src/services/run-resume.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { prepareStrictV2MockResumePreview } from '../../src/services/strict-v2-resume-preview.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(
  new URL('./strict-v2-prespawn-parent-death-retry-m6-worker.ts', import.meta.url),
);

function start(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [viteNode, workerPath, ...args], {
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
  void exit.catch(() => undefined);
  return { child, exit, output: () => ({ stdout, stderr }) };
}

async function waitFor(predicate: () => boolean, failure: () => string): Promise<void> {
  const deadline = Date.now() + 20000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(failure());
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('pre-spawn lost response after parent death', () => {
  it('replays without a second owner while the bound child is alive, then fences it', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-parent-retry-'));
    const path = join(directory, 'history.sqlite');
    const approvalPath = join(directory, 'approval.json');
    const readyPath = join(directory, 'child-ready');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
    for (const key of Object.keys(env))
      if (key.startsWith('LC_CONFIG_') || key.startsWith('LC_MOCK_')) delete env[key];
    const { db, input } = strictV2InitialFixture(path);
    const workers: ReturnType<typeof start>[] = [];
    let childPid: number | undefined;
    try {
      const procedure = structuredClone(findProcedure('civil_ordinary'));
      for (const run of [input.snapshot.run.root, input.snapshot.run.children[0]]) {
        run.procedure_id = procedure.id;
        run.procedure_version = procedure.version;
      }
      input.snapshot.run.procedure = procedure;
      Object.assign(input.snapshot.run.provider, {
        provider: 'mock',
        model: 'mock',
        baseUrl: '',
        credentialScope: '',
      });
      input.snapshot.pricing.inputUsdPerMillion = 0;
      input.snapshot.pricing.outputUsdPerMillion = 0;
      input.snapshot.run.pricing = { ...input.snapshot.pricing };
      const machine = createMachineState(procedure, input.snapshot.run.root.profile, []);
      machine.status = 'running';
      input.checkpoints[0].machine = save(machine, 0);
      db.prepare(
        "UPDATE runs SET procedure_id = ?, procedure_version = ? WHERE id IN ('root', 'child')",
      ).run(procedure.id, String(procedure.version));
      setAppState(db, 'config.default_provider', 'mock');
      setAppState(db, 'config.global_budget_usd', '2');
      strictV2Write(db, () => {
        createStrictV2InitialHistory(db, input);
        const base = {
          rootId: 'root',
          generation: 1,
          workerPid: process.pid,
          processIdentity: 'test-process',
          handshakeNonceId: 'nonce',
          createdAt: 'later',
        };
        appendStrictV2Event(
          db,
          { ...base, operationId: 'drain', kind: 'drain', arguments: { state: 'drained' } },
          null,
        );
        appendStrictV2Event(
          db,
          { ...base, operationId: 'error', kind: 'error', arguments: {} },
          null,
        );
        db.exec(
          "UPDATE strict_v2_attempts SET state = 'draining' WHERE root_id = 'root'; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later' WHERE root_id = 'root'; UPDATE runs SET status = 'errored' WHERE id = 'root'",
        );
      });
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'parent-death-retry',
        previewToken: prepareStrictV2MockResumePreview(db, 'root').previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      writeFileSync(approvalPath, JSON.stringify(approval));

      const owner = start([path, approvalPath, 'owner', readyPath], env);
      workers.push(owner);
      await waitFor(
        () => existsSync(readyPath),
        () => `Child did not reach its start gate: ${JSON.stringify(owner.output())}`,
      );
      const attempt = db
        .prepare(
          'SELECT worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts WHERE generation = 2',
        )
        .get() as {
        worker_pid: number;
        process_identity: string;
        handshake_nonce_id: string;
        state: string;
      };
      expect(attempt.state).toBe('active');
      childPid = attempt.worker_pid;
      expect(childPid).not.toBe(owner.child.pid);
      const observation = observeStrictV2DeadOwner(db, 'root');
      expect(observation).toMatchObject({ generation: 2, workerPid: childPid });
      expect(recoverStrictV2DeadOwner(db, observation!)).toBe(false);
      expect(() => claimStrictV2Execution(db, 'root')).toThrow();

      expect(owner.child.kill('SIGKILL')).toBe(true);
      expect(await owner.exit).toEqual({ code: null, signal: 'SIGKILL' });
      expect(recoverStrictV2DeadOwner(db, observation!)).toBe(false);
      expect(() => claimStrictV2Execution(db, 'root')).toThrow();
      const before = {
        attempts: db.prepare('SELECT * FROM strict_v2_attempts ORDER BY generation').all(),
        decisions: db.prepare('SELECT * FROM strict_v2_resume_decisions').all(),
        bindings: db.prepare('SELECT * FROM strict_v2_spawn_capability_bindings').all(),
        calls: db.prepare('SELECT * FROM strict_v2_call_receipts ORDER BY rowid').all(),
      };
      expect(before.attempts).toHaveLength(2);
      expect(before.decisions).toHaveLength(1);
      expect(before.bindings).toHaveLength(1);
      expect(sumRunningCaps(db)).toBe(2);

      const retry = start([path, approvalPath, 'retry'], env);
      const conflict = start([path, approvalPath, 'conflict'], env);
      workers.push(retry, conflict);
      const exits = await Promise.all([retry.exit, conflict.exit]);
      expect(exits[0], retry.output().stderr).toEqual({ code: 0, signal: null });
      expect(exits[1], conflict.output().stderr).toEqual({ code: 0, signal: null });
      const replay = JSON.parse(retry.output().stdout.trim());
      expect(replay).toMatchObject({
        registered: false,
        result: {
          replayed: true,
          receipt: { approval, decision: 'accepted', generation: 2 },
        },
      });
      expect(JSON.parse(conflict.output().stdout.trim())).toEqual({
        error: 'Resume approval conflict',
        registered: false,
      });
      expect(db.prepare('SELECT * FROM strict_v2_attempts ORDER BY generation').all()).toEqual(
        before.attempts,
      );
      expect(db.prepare('SELECT * FROM strict_v2_resume_decisions').all()).toEqual(
        before.decisions,
      );
      expect(db.prepare('SELECT * FROM strict_v2_spawn_capability_bindings').all()).toEqual(
        before.bindings,
      );
      expect(db.prepare('SELECT * FROM strict_v2_call_receipts ORDER BY rowid').all()).toEqual(
        before.calls,
      );
      expect(sumRunningCaps(db)).toBe(2);
      expect(previewResume(db, 'root').eligible).toBe(false);

      process.kill(childPid, 'SIGKILL');
      let recovered = false;
      await waitFor(
        () => {
          const current = observeStrictV2DeadOwner(db, 'root');
          recovered = current !== null && recoverStrictV2DeadOwner(db, current);
          return recovered;
        },
        () => 'Child did not become recoverable after termination',
      );
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('orphaned');
      expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toEqual([]);
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(0);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
      childPid = undefined;
    } finally {
      if (childPid !== undefined) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // The child has already exited.
        }
      }
      for (const { child } of workers)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(workers.map(({ exit }) => exit));
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60000);
});
