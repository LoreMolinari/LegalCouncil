import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { checkStrictV2SettlementLease } from '../../src/db/strict-v2-root-settlement.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import {
  validateStrictV2History,
  validateStrictV2TerminalHistory,
} from '../../src/engine/strict-validator-v2.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { challengeStrictV2Child } from '../../src/services/strict-v2-handshake.js';
import {
  spawnStrictV2HandshakenExitWorker,
  useStrictV2ExitAuthorization,
} from '../../src/services/strict-v2-exit.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const worker = fileURLToPath(new URL('./strict-v2-bootstrap-child-worker.ts', import.meta.url));
const resumeWorker = fileURLToPath(new URL('./strict-v2-resume-child-worker.ts', import.meta.url));
const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const children = new Set<ChildProcess>();
const directories = new Set<string>();

function fixture(rootId = 'root') {
  const directory = mkdtempSync(join(tmpdir(), 'lc-v2-child-'));
  directories.add(directory);
  const path = join(directory, 'launch.db');
  const { db, input } = strictV2InitialFixture(path);
  const snapshot = structuredClone(input.snapshot);
  const root = snapshot.run.root;
  root.id = rootId;
  const procedure = findProcedure('civil_ordinary');
  root.procedure_id = procedure.id;
  root.procedure_version = procedure.version;
  snapshot.run.procedure = procedure;
  snapshot.run.children[0] = { ...root, id: `${rootId}-1` };
  snapshot.run.provider = {
    ...snapshot.run.provider,
    provider: 'mock',
    baseUrl: '',
    model: 'mock',
    credentialScope: '',
  };
  snapshot.pricing.inputUsdPerMillion = 0;
  snapshot.pricing.outputUsdPerMillion = 0;
  snapshot.run.pricing = { ...snapshot.pricing };
  const machine = createMachineState(snapshot.run.procedure, root.profile, root.axes);
  machine.status = 'running';
  const checkpoints = [
    {
      version: 1 as const,
      childId: `${rootId}-1`,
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
  const inputPath = join(directory, 'prepared.json');
  writeFileSync(inputPath, JSON.stringify({ snapshot, checkpoints }));
  return { db, path, inputPath, snapshot, checkpoints };
}

function start(
  path: string,
  inputPath: string,
  mode = '',
  interruptAfterTurn?: string,
): ChildProcess {
  const env = { ...process.env };
  delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
  delete env.LC_CONFIG_DEFAULT_PROVIDER;
  const args = [viteNode, worker, path, inputPath, mode];
  if (interruptAfterTurn !== undefined) args.push(interruptAfterTurn);
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env,
  });
  children.add(child);
  return child;
}

function result(child: ChildProcess): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    child.on('message', (message) => {
      if (message && typeof message === 'object' && 'result' in message)
        resolve(message as Record<string, unknown>);
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Child exited without reporting bootstrap')));
  });
}

afterEach(async () => {
  await Promise.all(
    [...children].map(async (child) => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }),
  );
  children.clear();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.clear();
});

describe('handshaken strict v2 child bootstrap', () => {
  it('refuses mock execution before reservation when the root is already claimed', async () => {
    const { db, path, inputPath } = fixture();
    const claim = claimStrictV2Execution(db, 'root');
    try {
      const child = start(path, inputPath, 'execute');
      const reported = result(child);
      await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      expect(await reported).toMatchObject({ result: 'refused' });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('pending');
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      expect(sumRunningCaps(db)).toBe(0);
    } finally {
      claim.release();
      db.close();
    }
  }, 15000);

  it('supervises the executing mock child using its committed handshake identity', async () => {
    const { db, path, inputPath } = fixture();
    const env = { ...process.env };
    delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
    delete env.LC_CONFIG_DEFAULT_PROVIDER;
    const supervisor = spawnStrictV2HandshakenExitWorker(
      { rootId: 'root', generation: 1 },
      process.execPath,
      [viteNode, worker, path, inputPath, 'execute'],
      { env },
    );
    try {
      const evidence = await supervisor.handshake;
      const authorization = await supervisor.exited;
      expect(authorization).toEqual({
        rootId: 'root',
        generation: 1,
        workerPid: evidence.pid,
        processIdentity: evidence.processIdentity,
        handshakeNonceId: evidence.handshakeId,
      });
      expect(
        db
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
      expect(
        validateStrictV2TerminalHistory(adaptVerifiedStrictV2History(db, 'root'), {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope: '',
        }),
      ).toMatchObject({ ok: true });
      const expected = {
        rootId: 'root',
        generation: 1,
        workerPid: evidence.pid,
        processIdentity: evidence.processIdentity,
        handshakeNonceId: evidence.handshakeId,
      };
      expect(
        await useStrictV2ExitAuthorization(authorization, expected, async (identity) => {
          expect(
            checkStrictV2SettlementLease(
              db,
              { ...identity, handshakeNonceId: evidence.handshakeId },
              (history) =>
                validateStrictV2TerminalHistory(history, {
                  engineRevision: 'strict-worker-v1',
                  pricingVersion: 'token-v1',
                  credentialScope: '',
                }),
            ),
          ).toBe(true);
          return false;
        }),
      ).toBe(false);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      supervisor.stop('SIGKILL');
      await supervisor.exited;
      db.close();
    }
  }, 15000);

  it('retains the committed reservation after a supervised worker failure', async () => {
    const rootId = 'supervised-failure-root';
    const { db, path, inputPath } = fixture(rootId);
    db.exec(
      "CREATE TRIGGER reject_worker_open BEFORE INSERT ON strict_v2_journal WHEN NEW.operation_type = 'open' BEGIN SELECT RAISE(ABORT, 'injected worker failure'); END",
    );
    const env = { ...process.env };
    delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
    delete env.LC_CONFIG_DEFAULT_PROVIDER;
    const supervisor = spawnStrictV2HandshakenExitWorker(
      { rootId, generation: 1 },
      process.execPath,
      [viteNode, worker, path, inputPath, 'execute'],
      { env },
    );
    try {
      const evidence = await supervisor.handshake;
      const authorization = await supervisor.exited;
      expect(authorization).toMatchObject({ workerPid: evidence.pid });
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(rootId)).toBe(
        'running',
      );
    } finally {
      supervisor.stop('SIGKILL');
      await supervisor.exited;
      db.close();
    }
  });

  it('runs the offline worker in the handshaken child and retains its reservation', async () => {
    const { db, path, inputPath } = fixture();
    try {
      const child = start(path, inputPath, 'execute');
      const reported = result(child);
      const evidence = await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      expect(await reported).toEqual({ result: 'completed' });
      expect(
        db
          .prepare(
            'SELECT worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts',
          )
          .get(),
      ).toEqual({
        worker_pid: child.pid,
        process_identity: evidence.processIdentity,
        handshake_nonce_id: evidence.handshakeId,
        state: 'drained',
      });
      const phases = db
        .prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid')
        .pluck()
        .all();
      expect(phases.length).toBeGreaterThan(0);
      expect(phases).toEqual(
        Array.from({ length: phases.length }, (_, index) =>
          index % 2 === 0 ? 'dispatch' : 'success',
        ),
      );
      expect(phases.length % 2).toBe(0);
      expect(
        validateStrictV2TerminalHistory(adaptVerifiedStrictV2History(db, 'root'), {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope: '',
        }),
      ).toMatchObject({ ok: true, spendUsd: 0 });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  }, 15000);

  it('interrupts the offline child only after a completed checkpoint and retains its cap', async () => {
    const { db, path, inputPath } = fixture();
    try {
      const child = start(path, inputPath, 'execute', '1');
      const reported = result(child);
      await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      expect(await reported).toEqual({ result: 'interrupted' });
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('drained');
      const phases = db
        .prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid')
        .pluck()
        .all();
      expect(phases.length).toBeGreaterThan(0);
      expect(phases).toEqual(
        Array.from({ length: phases.length }, (_, index) =>
          index % 2 === 0 ? 'dispatch' : 'success',
        ),
      );
      expect(phases.length % 2).toBe(0);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(0);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect(sumRunningCaps(db)).toBe(2);
      expect(
        validateStrictV2History(adaptVerifiedStrictV2History(db, 'root'), {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope: '',
        }),
      ).toMatchObject({ ok: true, spendUsd: 0 });
    } finally {
      db.close();
    }
  }, 15000);

  it('continues a clean interruption in a second handshaken subprocess without repeated calls', async () => {
    const { db, path, inputPath } = fixture();
    try {
      const first = start(path, inputPath, 'execute', '1');
      const firstResult = result(first);
      const firstExit = once(first, 'exit');
      const firstIdentity = await challengeStrictV2Child(first, { rootId: 'root', generation: 1 });
      expect(await firstResult).toEqual({ result: 'interrupted' });
      expect(await firstExit).toEqual([0, null]);
      const firstCalls = db
        .prepare(
          "SELECT call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .pluck()
        .all();
      expect(firstCalls.length).toBeGreaterThan(0);
      const compatibility = {
        engineRevision: 'strict-worker-v1' as const,
        pricingVersion: 'token-v1' as const,
        credentialScope: '',
      };
      const preview = previewStrictV2(
        db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
        {
          replay: replayStrictV2Generations,
          verify: verifyStrictV2GenerationHistory,
        },
      );
      expect(preview).toMatchObject({ replayValid: true, admissionAllowed: false });
      const approvalPath = `${inputPath}.approval`;
      writeFileSync(
        approvalPath,
        JSON.stringify({
          version: 2,
          rootId: 'root',
          requestId: 'test-two-child-resume',
          previewToken: preview.previewToken,
          approvedCapUsd: 2,
          confirmCost: true,
          acknowledgeUncertainCharges: true,
        }),
      );
      setAppState(db, 'config.default_provider', 'openai');
      const incompatible = spawn(process.execPath, [viteNode, resumeWorker, path, approvalPath], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      children.add(incompatible);
      const incompatibleResult = result(incompatible);
      const incompatibleExit = once(incompatible, 'exit');
      await challengeStrictV2Child(incompatible, { rootId: 'root', generation: 2 });
      expect(await incompatibleResult).toMatchObject({
        result: 'refused',
        message: 'Strict v2 mock resume configuration unavailable',
      });
      await incompatibleExit;
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(0);
      setAppState(db, 'config.default_provider', 'mock');
      const wrongGeneration = spawn(
        process.execPath,
        [viteNode, resumeWorker, path, approvalPath, '3'],
        { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
      );
      children.add(wrongGeneration);
      const wrongGenerationResult = result(wrongGeneration);
      const wrongGenerationExit = once(wrongGeneration, 'exit');
      await challengeStrictV2Child(wrongGeneration, { rootId: 'root', generation: 3 });
      expect(await wrongGenerationResult).toMatchObject({
        result: 'refused',
        message: 'Strict v2 mock resume history incompatible',
      });
      await wrongGenerationExit;
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(0);
      const claim = claimStrictV2Execution(db, 'root');
      const refused = spawn(process.execPath, [viteNode, resumeWorker, path, approvalPath], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      children.add(refused);
      const refusedResult = result(refused);
      const refusedExit = once(refused, 'exit');
      try {
        await challengeStrictV2Child(refused, { rootId: 'root', generation: 2 });
        expect(await refusedResult).toMatchObject({ result: 'refused' });
        await refusedExit;
        expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
        expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(0);
        expect(sumRunningCaps(db)).toBe(2);
      } finally {
        claim.release();
      }
      const second = spawn(process.execPath, [viteNode, resumeWorker, path, approvalPath], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      children.add(second);
      const secondResult = result(second);
      const secondExit = once(second, 'exit');
      const secondIdentity = await challengeStrictV2Child(second, {
        rootId: 'root',
        generation: 2,
      });
      expect(await secondResult).toEqual({ result: 'completed' });
      expect(await secondExit).toEqual([0, null]);
      expect(
        db
          .prepare(
            'SELECT generation, worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts ORDER BY generation',
          )
          .all(),
      ).toEqual([
        {
          generation: 1,
          worker_pid: firstIdentity.pid,
          process_identity: firstIdentity.processIdentity,
          handshake_nonce_id: firstIdentity.handshakeId,
          state: 'drained',
        },
        {
          generation: 2,
          worker_pid: secondIdentity.pid,
          process_identity: secondIdentity.processIdentity,
          handshake_nonce_id: secondIdentity.handshakeId,
          state: 'drained',
        },
      ]);
      const calls = db
        .prepare(
          "SELECT generation, call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .all() as { generation: number; call_id: string }[];
      expect(calls.filter((call) => call.generation === 1).map((call) => call.call_id)).toEqual(
        firstCalls,
      );
      expect(calls.some((call) => call.generation === 2)).toBe(true);
      expect(new Set(calls.map((call) => call.call_id)).size).toBe(calls.length);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(calls.length);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(calls.length);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect(sumRunningCaps(db)).toBe(2);
      const replay = spawn(process.execPath, [viteNode, resumeWorker, path, approvalPath], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      children.add(replay);
      const replayResult = result(replay);
      const replayExit = once(replay, 'exit');
      await challengeStrictV2Child(replay, { rootId: 'root', generation: 2 });
      expect(await replayResult).toEqual({ result: 'undrained' });
      await replayExit;
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(
        calls.length * 2,
      );
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      db.close();
    }
  }, 30000);

  it.each(['0', '-1', '1.5', 'NaN'])(
    'rejects invalid mock checkpoint interruption %s before reservation',
    async (interruptAfterTurn) => {
      const { db, path, inputPath } = fixture();
      try {
        const child = start(path, inputPath, 'execute', interruptAfterTurn);
        expect(await result(child)).toMatchObject({
          result: 'refused',
          message: 'Invalid mock checkpoint interruption turn',
        });
        expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
        expect(sumRunningCaps(db)).toBe(0);
      } finally {
        db.close();
      }
    },
  );

  it('does not execute when handshaken bootstrap cannot reserve', async () => {
    const { db, path, inputPath } = fixture();
    try {
      setAppState(db, 'config.global_budget_usd', '1');
      const child = start(path, inputPath, 'execute');
      const reported = result(child);
      await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      expect(await reported).toMatchObject({
        result: 'refused',
        message: 'Global budget exceeded',
      });
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('pending');
    } finally {
      db.close();
    }
  });

  it('retains the reservation when the first worker mutation fails after commit', async () => {
    const { db, path, inputPath } = fixture();
    try {
      db.exec(
        "CREATE TRIGGER reject_worker_open BEFORE INSERT ON strict_v2_journal WHEN NEW.operation_type = 'open' BEGIN SELECT RAISE(ABORT, 'injected worker failure'); END",
      );
      const child = start(path, inputPath, 'execute');
      const reported = result(child);
      await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      expect(await reported).toEqual({ result: 'uncertain' });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('commits the actual child handshake as the owner without dispatching or releasing', async () => {
    const { db, path, inputPath } = fixture();
    try {
      const child = start(path, inputPath);
      const reported = result(child);
      const evidence = await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      expect(await reported).toEqual({ result: 'committed' });
      expect(
        db
          .prepare(
            'SELECT worker_pid, generation, process_identity, handshake_nonce_id, state FROM strict_v2_attempts',
          )
          .get(),
      ).toEqual({
        worker_pid: child.pid,
        generation: 1,
        process_identity: evidence.processIdentity,
        handshake_nonce_id: evidence.handshakeId,
        state: 'active',
      });
      expect(db.prepare("SELECT status, owner_pid FROM runs WHERE id = 'root'").get()).toEqual({
        status: 'running',
        owner_pid: child.pid,
      });
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('refuses mismatched generation without creating a reservation', async () => {
    const { db, path, inputPath } = fixture();
    try {
      const child = start(path, inputPath);
      const reported = result(child);
      await expect(
        challengeStrictV2Child(child, { rootId: 'root', generation: 2 }),
      ).rejects.toThrow();
      expect((await reported).result).toBe('refused');
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('pending');
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('rechecks the stored budget under the reservation lock', async () => {
    const { db, path, inputPath } = fixture();
    try {
      setAppState(db, 'config.global_budget_usd', '1');
      const child = start(path, inputPath);
      const reported = result(child);
      await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      expect(await reported).toMatchObject({
        result: 'refused',
        message: 'Global budget exceeded',
      });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('pending');
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('fails closed on an invalid stored budget under the reservation lock', async () => {
    const { db, path, inputPath } = fixture();
    try {
      setAppState(db, 'config.global_budget_usd', '0x10');
      const child = start(path, inputPath);
      const reported = result(child);
      await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      expect(await reported).toMatchObject({
        result: 'refused',
        message: expect.stringMatching(/Invalid global budget/),
      });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('pending');
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('revalidates provider settings after a competing transaction commits', async () => {
    const { db, path, inputPath } = fixture();
    try {
      db.exec('BEGIN IMMEDIATE');
      setAppState(db, 'config.default_provider', 'openai');
      const child = start(path, inputPath, 'execute');
      const reported = result(child);
      await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      db.exec('COMMIT');
      expect(await reported).toMatchObject({
        result: 'refused',
        message: 'Strict v2 mock provider configuration changed before reservation',
      });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('pending');
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
    } finally {
      if (db.inTransaction) db.exec('ROLLBACK');
      db.close();
    }
  });

  it.each(['openai', 'anthropic', 'litellm'])(
    'refuses a provider changed to %s before the reservation',
    async (provider) => {
      const { db, path, inputPath } = fixture();
      try {
        setAppState(db, 'config.default_provider', provider);
        const child = start(path, inputPath, 'execute');
        const reported = result(child);
        await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
        expect(await reported).toMatchObject({
          result: 'refused',
          message: 'Strict v2 mock provider configuration changed before reservation',
        });
        expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
          'pending',
        );
        expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
        expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
        expect(
          db.prepare("SELECT count(*) FROM runs WHERE parent_run_id = 'root'").pluck().get(),
        ).toBe(0);
      } finally {
        db.close();
      }
    },
  );

  it('honors the child environment provider override under the reservation lock', async () => {
    const { db, path, inputPath } = fixture();
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, LC_CONFIG_DEFAULT_PROVIDER: 'openai' };
      delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
      const child = spawn(process.execPath, [viteNode, worker, path, inputPath], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env,
      });
      children.add(child);
      const reported = result(child);
      await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      expect(await reported).toMatchObject({
        result: 'refused',
        message: 'Strict v2 mock provider configuration changed before reservation',
      });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('pending');
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('refuses a structurally valid stale procedure without reserving or dispatching', async () => {
    const { db, path, inputPath, snapshot, checkpoints } = fixture();
    try {
      snapshot.run.procedure.label_it = 'stale procedure';
      writeFileSync(inputPath, JSON.stringify({ snapshot, checkpoints }));
      const child = start(path, inputPath, 'execute');
      const reported = result(child);
      await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      expect(await reported).toMatchObject({
        result: 'refused',
        message: 'Strict v2 procedure changed before reservation',
      });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('pending');
      expect(sumRunningCaps(db)).toBe(0);
      for (const table of [
        'strict_v2_roots',
        'strict_v2_attempts',
        'strict_v2_checkpoints',
        'strict_v2_journal',
        'strict_v2_call_receipts',
      ]) {
        expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
      }
      expect(
        db.prepare("SELECT count(*) FROM runs WHERE parent_run_id = 'root'").pluck().get(),
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it('rejects a non-mock snapshot before answering or reserving', async () => {
    const { db, path, inputPath, snapshot, checkpoints } = fixture();
    try {
      snapshot.run.provider.provider = 'openai';
      writeFileSync(inputPath, JSON.stringify({ snapshot, checkpoints }));
      const child = start(path, inputPath);
      const reported = result(child);
      await expect(
        challengeStrictV2Child(child, { rootId: 'root', generation: 1 }),
      ).rejects.toThrow();
      expect(await reported).toMatchObject({
        result: 'refused',
        message: 'Strict v2 child bootstrap requires an offline mock',
      });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('pending');
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('rolls back the reservation when initial evidence publication fails', async () => {
    const { db, path, inputPath } = fixture();
    try {
      db.exec(
        "CREATE TRIGGER reject_launch BEFORE INSERT ON strict_v2_journal BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
      );
      const child = start(path, inputPath);
      const reported = result(child);
      await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      expect(await reported).toMatchObject({ result: 'refused', message: 'injected failure' });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('pending');
      expect(
        db.prepare("SELECT count(*) FROM runs WHERE parent_run_id = 'root'").pluck().get(),
      ).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('retains the committed reservation after the child exits', async () => {
    const { db, path, inputPath } = fixture();
    try {
      const child = start(path, inputPath);
      const reported = result(child);
      const exited = once(child, 'exit');
      await challengeStrictV2Child(child, { rootId: 'root', generation: 1 });
      expect((await reported).result).toBe('committed');
      await exited;
      prepareStrictV2Writer(db);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
    } finally {
      db.close();
    }
  });
});
