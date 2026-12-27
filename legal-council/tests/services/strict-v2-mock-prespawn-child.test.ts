import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { admitStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { computeResumePreview } from '../../src/services/resume-service.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { challengeStrictV2Child } from '../../src/services/strict-v2-handshake.js';
import { admitStrictV2MockPrespawn } from '../../src/services/strict-v2-mock-prespawn-admission.js';
import { sendStrictV2PrespawnCapability } from '../../src/services/strict-v2-prespawn-ipc.js';
import { sendStrictV2PrespawnStart } from '../../src/services/strict-v2-prespawn-start.js';
import { superviseStrictV2PrespawnControl } from '../../src/services/strict-v2-prespawn-supervisor.js';
import { prepareStrictV2MockResumePreview } from '../../src/services/strict-v2-resume-preview.js';
import { strictV2MockResumeCompatibility } from '../../src/services/strict-v2-resume-preview.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const directories: string[] = [];
const children = new Set<ChildProcess>();
const binding = { rootId: 'root', generation: 2 };
const vite = fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url));
const worker = fileURLToPath(new URL('./strict-v2-mock-prespawn-child-worker.ts', import.meta.url));
const supervisedWorker = fileURLToPath(
  new URL('./strict-v2-mock-prespawn-supervised-worker.ts', import.meta.url),
);

function fixture(changedProcedure = false) {
  const directory = mkdtempSync(join(tmpdir(), 'lc-mock-prespawn-child-'));
  directories.push(directory);
  const path = join(directory, 'history.db');
  const { db, input } = strictV2InitialFixture(path);
  const procedure = structuredClone(findProcedure('civil_ordinary'));
  if (changedProcedure) procedure.label_it += ' changed';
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
  setAppState(db, 'config.global_budget_usd', '50');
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
      {
        ...base,
        operationId: 'drain',
        kind: 'drain',
        arguments: { state: 'drained' },
      },
      null,
    );
    appendStrictV2Event(
      db,
      {
        ...base,
        operationId: 'error',
        kind: 'error',
        arguments: {},
      },
      null,
    );
    db.exec(
      "UPDATE strict_v2_attempts SET state = 'draining' WHERE root_id = 'root'; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later' WHERE root_id = 'root'; UPDATE runs SET status = 'errored' WHERE id = 'root'",
    );
  });
  const preview = prepareStrictV2MockResumePreview(db, 'root');
  return { db, path, preview, changedProcedure };
}

function admit(data: ReturnType<typeof fixture>) {
  const approval = {
    version: 2,
    rootId: 'root',
    requestId: 'request',
    previewToken: data.preview.previewToken,
    approvedCapUsd: 2,
    confirmCost: true,
    acknowledgeUncertainCharges: true,
  } as const;
  const result = data.changedProcedure
    ? admitStrictV2Prespawn(
        data.db,
        approval,
        {
          compatibility: strictV2MockResumeCompatibility,
          validate: validateStrictV2History,
          generations: {
            replay: replayStrictV2Generations,
            verify: verifyStrictV2GenerationHistory,
          },
          validateGenerations: validateStrictV2GenerationPolicy,
        },
        readStrictV2AdmissionBudget,
      )
    : admitStrictV2MockPrespawn(data.db, approval);
  if (result.replayed || !result.capability) throw new Error('Missing capability');
  return result.capability;
}

function start(path: string) {
  const env = { ...process.env };
  delete env.LC_CONFIG_DEFAULT_PROVIDER;
  delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
  const child = spawn(process.execPath, [vite, worker, path], {
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child);
  const outcome = new Promise<Record<string, unknown>>((resolve, reject) => {
    child.on('message', (message: unknown) => {
      if (
        message &&
        typeof message === 'object' &&
        'kind' in message &&
        (message.kind === 'result' || message.kind === 'failure')
      )
        resolve(message as Record<string, unknown>);
    });
    child.once('exit', () => reject(new Error('Child exited before result')));
  });
  return { child, outcome };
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
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('offline pre-spawn mock child', () => {
  it('works with the real supervisor and its post-transfer bound listener', async () => {
    const data = fixture();
    const previousProvider = process.env.LC_CONFIG_DEFAULT_PROVIDER;
    const previousBudget = process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
    delete process.env.LC_CONFIG_DEFAULT_PROVIDER;
    delete process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
    let control: ReturnType<typeof superviseStrictV2PrespawnControl> | undefined;
    try {
      const capability = admit(data);
      control = superviseStrictV2PrespawnControl(
        data.db,
        binding,
        capability,
        process.execPath,
        [vite, supervisedWorker],
        10000,
      );
      const evidence = await control.ready;
      expect(await control.exited).toEqual({ code: 0, signal: null });
      expect(
        data.db
          .prepare(
            'SELECT worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts WHERE generation = 2',
          )
          .get(),
      ).toMatchObject({
        worker_pid: evidence.pid,
        process_identity: evidence.processIdentity,
        state: 'drained',
      });
      expect(sumRunningCaps(data.db)).toBe(2);
    } finally {
      control?.stop();
      if (control) await control.exited;
      if (previousProvider === undefined) delete process.env.LC_CONFIG_DEFAULT_PROVIDER;
      else process.env.LC_CONFIG_DEFAULT_PROVIDER = previousProvider;
      if (previousBudget === undefined) delete process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
      else process.env.LC_CONFIG_GLOBAL_BUDGET_USD = previousBudget;
      data.db.close();
    }
  }, 20000);

  it('binds the durable nonce, executes offline and releases only after drain', async () => {
    const data = fixture();
    try {
      const capability = admit(data);
      const nonce = data.db
        .prepare('SELECT handshake_nonce_id FROM strict_v2_attempts WHERE generation = 2')
        .pluck()
        .get();
      const { child, outcome } = start(data.path);
      const evidence = await challengeStrictV2Child(child, binding);
      const bound = new Promise<void>((resolve) => {
        child.on('message', (message: unknown) => {
          if (
            message &&
            typeof message === 'object' &&
            'kind' in message &&
            message.kind === 'bound'
          )
            resolve();
        });
      });
      await sendStrictV2PrespawnCapability(child, binding, capability);
      await bound;
      await sendStrictV2PrespawnStart(child, evidence);
      expect(await outcome).toMatchObject({ kind: 'result', result: { status: 'completed' } });
      expect(nonce).not.toBe(evidence.handshakeId);
      expect(
        data.db
          .prepare(
            'SELECT worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts WHERE generation = 2',
          )
          .get(),
      ).toEqual({
        worker_pid: evidence.pid,
        process_identity: evidence.processIdentity,
        handshake_nonce_id: nonce,
        state: 'drained',
      });
      expect(
        data.db.prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings').pluck().get(),
      ).toBe(1);
      expect(
        data.db
          .prepare(
            "SELECT count(*) FROM strict_v2_call_receipts WHERE generation = 2 AND phase = 'dispatch'",
          )
          .pluck()
          .get(),
      ).toBeGreaterThan(0);
      expect(sumRunningCaps(data.db)).toBe(2);
      expect(computeResumePreview(data.db, 'root').eligible).toBe(false);
      const claim = claimStrictV2Execution(data.db, 'root');
      claim.release();
    } finally {
      data.db.close();
    }
  }, 20000);

  it('retains a bound claim and dispatches nothing if settings change after admission', async () => {
    const data = fixture();
    try {
      const capability = admit(data);
      setAppState(data.db, 'config.default_provider', 'openai');
      const { child, outcome } = start(data.path);
      await challengeStrictV2Child(child, binding);
      await sendStrictV2PrespawnCapability(child, binding, capability);
      expect(await outcome).toMatchObject({
        kind: 'failure',
        message: expect.stringMatching(/configuration unavailable/),
      });
      expect(
        data.db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('active');
      expect(
        data.db
          .prepare('SELECT count(*) FROM strict_v2_call_receipts WHERE generation = 2')
          .pluck()
          .get(),
      ).toBe(0);
      expect(() => claimStrictV2Execution(data.db, 'root')).toThrow();
      expect(sumRunningCaps(data.db)).toBe(2);
    } finally {
      data.db.close();
    }
  }, 20000);

  it('rejects an invalid capability without binding or dispatch, retaining the claim', async () => {
    const data = fixture();
    try {
      admit(data);
      const { child, outcome } = start(data.path);
      await challengeStrictV2Child(child, binding);
      await sendStrictV2PrespawnCapability(child, binding, 'aa'.repeat(32));
      expect(await outcome).toMatchObject({
        kind: 'failure',
        message: expect.stringMatching(/capability/),
      });
      expect(
        data.db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('unbound');
      expect(
        data.db.prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings').pluck().get(),
      ).toBe(0);
      expect(
        data.db
          .prepare('SELECT count(*) FROM strict_v2_call_receipts WHERE generation = 2')
          .pluck()
          .get(),
      ).toBe(0);
      expect(() => claimStrictV2Execution(data.db, 'root')).toThrow();
    } finally {
      data.db.close();
    }
  }, 20000);

  it('rejects an incompatible persisted procedure after binding', async () => {
    const data = fixture(true);
    try {
      const capability = admit(data);
      const { child, outcome } = start(data.path);
      await challengeStrictV2Child(child, binding);
      await sendStrictV2PrespawnCapability(child, binding, capability);
      expect(await outcome).toMatchObject({
        kind: 'failure',
        message: expect.stringMatching(/history incompatible/),
      });
      expect(
        data.db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('active');
      expect(
        data.db
          .prepare('SELECT count(*) FROM strict_v2_call_receipts WHERE generation = 2')
          .pluck()
          .get(),
      ).toBe(0);
      expect(() => claimStrictV2Execution(data.db, 'root')).toThrow();
    } finally {
      data.db.close();
    }
  }, 20000);

  it('retains the claim when drain publication fails', async () => {
    const data = fixture();
    try {
      const capability = admit(data);
      data.db.exec(`CREATE TRIGGER reject_resume_drain BEFORE UPDATE OF state ON strict_v2_attempts
        WHEN OLD.generation = 2 AND NEW.state = 'draining'
        BEGIN SELECT RAISE(ABORT, 'drain failed'); END`);
      const { child, outcome } = start(data.path);
      const evidence = await challengeStrictV2Child(child, binding);
      const bound = new Promise<void>((resolve) => {
        child.on('message', (message: unknown) => {
          if (
            message &&
            typeof message === 'object' &&
            'kind' in message &&
            message.kind === 'bound'
          )
            resolve();
        });
      });
      await sendStrictV2PrespawnCapability(child, binding, capability);
      await bound;
      await sendStrictV2PrespawnStart(child, evidence);
      expect(await outcome).toMatchObject({ kind: 'result', result: { status: 'undrained' } });
      expect(
        data.db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('active');
      expect(() => claimStrictV2Execution(data.db, 'root')).toThrow();
      expect(sumRunningCaps(data.db)).toBe(2);
    } finally {
      data.db.close();
    }
  }, 20000);
});
