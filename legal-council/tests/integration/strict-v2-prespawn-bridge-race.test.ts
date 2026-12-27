import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { lookupStrictV2AtomicDecision } from '../../src/db/strict-v2-accepted-receipt.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { claimStrictV2Parent } from '../../src/db/strict-v2-parent-claim.js';
import { recoverStrictV2UnboundAdmission } from '../../src/services/strict-v2-prespawn-recovery.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { bridgeStrictV2MockPrespawn } from '../../src/services/strict-v2-prespawn-bridge.js';
import { prepareStrictV2MockResumePreview } from '../../src/services/strict-v2-resume-preview.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(
  new URL('./strict-v2-prespawn-bridge-race-worker.ts', import.meta.url),
);
const crashWorkerPath = fileURLToPath(
  new URL('./strict-v2-prespawn-admission-crash-worker.ts', import.meta.url),
);
const recoveryWorkerPath = fileURLToPath(
  new URL('./strict-v2-prespawn-recovery-lock-worker.ts', import.meta.url),
);

function startWorker(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [viteNode, workerPath, ...args], { env, stdio: 'pipe' });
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
  return { child, exit, output: () => ({ stdout, stderr }) };
}

async function waitReady(paths: string[], workers: ReturnType<typeof startWorker>[]) {
  const deadline = Date.now() + 15000;
  while (!paths.every(existsSync)) {
    if (
      workers.some(({ child }) => child.exitCode !== null || child.signalCode !== null) ||
      Date.now() > deadline
    )
      throw new Error(
        `Contenders did not reach barrier: ${JSON.stringify(workers.map((w) => w.output()))}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function fixture(path: string) {
  const { db, input } = strictV2InitialFixture(path);
  const procedure = structuredClone(findProcedure('civil_ordinary'));
  input.snapshot.run.root.procedure_id = procedure.id;
  input.snapshot.run.root.procedure_version = procedure.version;
  input.snapshot.run.children[0].procedure_id = procedure.id;
  input.snapshot.run.children[0].procedure_version = procedure.version;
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
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  strictV2Write(db, () => {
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
    appendStrictV2Event(db, { ...base, operationId: 'error', kind: 'error', arguments: {} }, null);
    db.exec(
      "UPDATE strict_v2_attempts SET state = 'draining' WHERE root_id = 'root'; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later' WHERE root_id = 'root'; UPDATE runs SET status = 'errored' WHERE id = 'root'",
    );
  });
  return db;
}

describe('pre-spawn bridge multiprocess admission races', () => {
  it('refuses admission while recovery owns the parent claim, then replays the accepted receipt', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-recovery-admission-race-'));
    const path = join(directory, 'history.sqlite');
    const readyPath = join(directory, 'recovery-ready');
    const proceedPath = join(directory, 'recovery-proceed');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
    for (const key of Object.keys(env))
      if (key.startsWith('LC_CONFIG_') || key.startsWith('LC_MOCK_')) delete env[key];
    const db = fixture(path);
    const registry = new LaunchRegistry();
    const preview = prepareStrictV2MockResumePreview(db, 'root');
    const approval = {
      version: 2 as const,
      rootId: 'root',
      requestId: 'request',
      previewToken: preview.previewToken,
      approvedCapUsd: 2,
      confirmCost: true as const,
      acknowledgeUncertainCharges: true as const,
    };
    const admitting = spawn(
      process.execPath,
      [viteNode, crashWorkerPath, path, 'committed', preview.previewToken],
      { env, stdio: 'pipe' },
    );
    let admissionOutput = '';
    let admissionError = '';
    admitting.stdout.on('data', (chunk: Buffer) => (admissionOutput += chunk.toString()));
    admitting.stderr.on('data', (chunk: Buffer) => (admissionError += chunk.toString()));
    const admissionExit = new Promise<void>((resolve) => admitting.once('close', () => resolve()));
    let recovery: ReturnType<typeof spawn> | undefined;
    let recoveryExit: Promise<void> | undefined;
    try {
      const deadline = Date.now() + 15000;
      while (!admissionOutput.includes('\n')) {
        if (admitting.exitCode !== null || admitting.signalCode !== null || Date.now() > deadline)
          throw new Error(`Admission did not commit: ${admissionError}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(() => recoverStrictV2UnboundAdmission(db, 'root')).toThrow();
      admitting.kill('SIGKILL');
      await admissionExit;
      recovery = spawn(
        process.execPath,
        [viteNode, recoveryWorkerPath, path, readyPath, proceedPath],
        {
          env,
          stdio: 'pipe',
        },
      );
      let recoveryOutput = '';
      let recoveryError = '';
      recovery.stdout?.on('data', (chunk: Buffer) => (recoveryOutput += chunk.toString()));
      recovery.stderr?.on('data', (chunk: Buffer) => (recoveryError += chunk.toString()));
      recoveryExit = new Promise<void>((resolve) => recovery?.once('close', () => resolve()));
      while (!existsSync(readyPath)) {
        if (recovery.exitCode !== null || recovery.signalCode !== null || Date.now() > deadline)
          throw new Error(`Recovery did not acquire its claim: ${recoveryError}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const replay = bridgeStrictV2MockPrespawn(db, registry, approval);
      expect(replay).toMatchObject({ replayed: true, receipt: { decision: 'accepted' } });
      expect(() =>
        bridgeStrictV2MockPrespawn(db, registry, { ...approval, requestId: 'different' }),
      ).toThrow('Resume admission is in progress; retry the same approval');
      expect(registry.has('root')).toBe(false);
      expect(sumRunningCaps(db)).toBe(2);
      writeFileSync(proceedPath, 'go');
      await recoveryExit;
      expect(recovery.exitCode, recoveryError).toBe(0);
      expect(recoveryOutput.trim()).toBe('2');
      expect(bridgeStrictV2MockPrespawn(db, registry, approval)).toEqual(replay);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('abandoned');
      expect(
        db.prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings').pluck().get(),
      ).toBe(0);
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      if (admitting.exitCode === null && admitting.signalCode === null) admitting.kill('SIGKILL');
      if (recovery && recovery.exitCode === null && recovery.signalCode === null)
        recovery.kill('SIGKILL');
      await Promise.allSettled([admissionExit, ...(recoveryExit ? [recoveryExit] : [])]);
      await registry.stopAll();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);

  it.each(['same', 'different'] as const)(
    'serializes %s request IDs and executes one fixed child',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-bridge-race-'));
      const path = join(directory, 'history.sqlite');
      const startPath = join(directory, 'start');
      const readyPaths = [join(directory, 'ready-1'), join(directory, 'ready-2')];
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
      for (const key of Object.keys(env))
        if (key.startsWith('LC_CONFIG_') || key.startsWith('LC_MOCK_')) delete env[key];
      const db = fixture(path);
      const workers: ReturnType<typeof startWorker>[] = [];
      try {
        workers.push(
          startWorker([path, startPath, readyPaths[0], 'request-one'], env),
          startWorker(
            [path, startPath, readyPaths[1], mode === 'same' ? 'request-one' : 'request-two'],
            env,
          ),
        );
        await waitReady(readyPaths, workers);
        const ready = readyPaths.map((readyPath) => JSON.parse(readFileSync(readyPath, 'utf8')));
        expect(new Set(ready.map((entry) => entry.pid)).size).toBe(2);
        expect(ready[0].token).toBe(ready[1].token);
        writeFileSync(startPath, 'go');
        const exits = await Promise.all(workers.map(({ exit }) => exit));
        exits.forEach((exit, index) =>
          expect(exit, workers[index].output().stderr).toEqual({ code: 0, signal: null }),
        );
        const results = workers.map(
          ({ output }) => JSON.parse(output().stdout.trim().split('\n')[0]).result,
        );
        expect(
          results.every((result) => Object.keys(result).sort().join(',') === 'receipt,replayed'),
        ).toBe(true);
        expect(
          results.filter((result) => !result.replayed && result.receipt.decision === 'accepted'),
        ).toHaveLength(1);
        if (mode === 'same') {
          expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
          expect(results[0].receipt).toEqual(results[1].receipt);
        } else {
          expect(
            results.find((result) => result.receipt.decision === 'rejected')?.receipt.code,
          ).toBe('stale_preview');
        }
        expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
        expect(db.prepare('SELECT count(*) FROM strict_v2_spawn_capabilities').pluck().get()).toBe(
          1,
        );
        expect(
          db.prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings').pluck().get(),
        ).toBe(1);
        expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
          1,
        );
        expect(
          db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
        ).toBe('drained');
        expect(
          db
            .prepare(
              "SELECT count(*) FROM strict_v2_call_receipts WHERE generation = 2 AND phase = 'dispatch'",
            )
            .pluck()
            .get(),
        ).toBeGreaterThan(0);
        expect(sumRunningCaps(db)).toBe(0);
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
      } finally {
        for (const { child } of workers)
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await Promise.allSettled(workers.map(({ exit }) => exit));
        db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});

describe('pre-spawn bridge admission crash boundaries', () => {
  it.each([
    'reservation',
    'attempt',
    'root',
    'capability',
    'parent',
    'journal',
    'decision',
    'provenance',
    'committed',
  ])(
    'preserves atomic admission after process death at %s',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-bridge-admission-crash-'));
      const path = join(directory, 'history.sqlite');
      const db = fixture(path);
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
      for (const key of Object.keys(env))
        if (key.startsWith('LC_CONFIG_') || key.startsWith('LC_MOCK_')) delete env[key];
      const registry = new LaunchRegistry();
      const preview = prepareStrictV2MockResumePreview(db, 'root');
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'request',
        previewToken: preview.previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const child = spawn(
        process.execPath,
        [viteNode, crashWorkerPath, path, mode, preview.previewToken],
        {
          env,
          stdio: 'pipe',
        },
      );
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
      try {
        const deadline = Date.now() + 15000;
        while (!stdout.includes('\n')) {
          if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline)
            throw new Error(`Admission barrier failed: ${stdout} ${stderr}`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(stdout).toBe(`${mode}\n`);
        if (mode === 'committed') {
          expect(child.exitCode).toBeNull();
          expect(child.signalCode).toBeNull();
          expect(sumRunningCaps(db)).toBe(2);
          expect(
            db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
          ).toBe('unbound');
          const claim = claimStrictV2Execution(db, 'root');
          try {
            claim.assertHeld();
          } finally {
            claim.release();
          }
          expect(prepareStrictV2MockResumePreview(db, 'root').cleanBoundary).toBe(false);
          expect(() => recoverStrictV2UnboundAdmission(db, 'root')).toThrow();
          expect(recoverOrphanedRuns(db, registry)).toBe(0);
          expect(
            db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
          ).toBe('unbound');
        }
        expect(child.kill('SIGKILL')).toBe(true);
        expect(await exit).toEqual({ code: null, signal: 'SIGKILL' });
        const committed = mode === 'committed';
        expect(sumRunningCaps(db)).toBe(committed ? 2 : 0);
        expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(
          committed ? 2 : 1,
        );
        expect(db.prepare('SELECT count(*) FROM strict_v2_spawn_capabilities').pluck().get()).toBe(
          Number(committed),
        );
        expect(
          db.prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings').pluck().get(),
        ).toBe(0);
        const decision = lookupStrictV2AtomicDecision(db, 'root', 'request');
        if (committed) {
          expect(decision).toMatchObject({
            status: 'recorded',
            receipt: { approval, decision: 'accepted', generation: 2 },
          });
          const replay = bridgeStrictV2MockPrespawn(db, registry, approval);
          expect(replay).toMatchObject({
            replayed: true,
            receipt: { approval, decision: 'accepted', generation: 2 },
          });
          expect(registry.has('root')).toBe(false);
          expect(sumRunningCaps(db)).toBe(2);
          const workerClaim = claimStrictV2Execution(db, 'root');
          try {
            expect(() => recoverStrictV2UnboundAdmission(db, 'root')).toThrow();
          } finally {
            workerClaim.release();
          }
          const parentClaim = claimStrictV2Parent(db, 'root');
          try {
            expect(() => recoverStrictV2UnboundAdmission(db, 'root')).toThrow();
          } finally {
            parentClaim.release();
          }
          expect(recoverOrphanedRuns(db, registry)).toBe(0);
          expect(sumRunningCaps(db)).toBe(2);
          expect(
            db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
          ).toBe('abandoned');
          expect(bridgeStrictV2MockPrespawn(db, registry, approval)).toEqual(replay);
          const nextPreview = prepareStrictV2MockResumePreview(db, 'root');
          expect(nextPreview.cleanBoundary).toBe(true);
          const next = bridgeStrictV2MockPrespawn(db, registry, {
            ...approval,
            requestId: 'next',
            previewToken: nextPreview.previewToken,
          });
          expect(next.receipt).toMatchObject({ decision: 'accepted', generation: 3 });
          await registry.get('root')?.done;
          expect(sumRunningCaps(db)).toBe(0);
        } else {
          expect(decision).toMatchObject({ status: 'pending_or_unknown' });
          const admitted = bridgeStrictV2MockPrespawn(db, registry, approval);
          expect(admitted).toMatchObject({
            replayed: false,
            receipt: { decision: 'accepted', generation: 2 },
          });
          await registry.get('root')?.done;
          expect(sumRunningCaps(db)).toBe(0);
        }
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exit.catch(() => undefined);
        await registry.stopAll();
        db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
