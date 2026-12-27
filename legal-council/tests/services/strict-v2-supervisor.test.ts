import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { findProcedure } from '../../src/services/run-setup.js';
import {
  superviseStrictV2MockLaunch,
  superviseStrictV2MockResume,
} from '../../src/services/strict-v2-supervisor.js';
import * as supervisor from '../../src/services/strict-v2-supervisor.js';
import { spawnStrictV2HandshakenExitWorker } from '../../src/services/strict-v2-exit.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import { prepareStrictV2MockResumePreview } from '../../src/services/strict-v2-resume-preview.js';
import {
  previewExperimentalMockResume,
  startExperimentalMockResume,
} from '../../src/services/resume-service.js';
import { previewResume } from '../../src/services/run-resume.js';
import { closeExperimentalMockResumeRequest } from '../../src/services/strict-v2-resume-integration.js';
import { startExperimentalConfiguredResume } from '../../src/services/strict-v2-configured-resume-supervisor.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { insertExperimentalReceipt } from '../../src/db/strict-v2-admission-schema.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { admitStrictV2MockPrespawn } from '../../src/services/strict-v2-mock-prespawn-admission.js';
import { superviseStrictV2PrespawnOfflineMock } from '../../src/services/strict-v2-prespawn-supervisor.js';
import { challengeStrictV2Child } from '../../src/services/strict-v2-handshake.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import {
  startStrictV2Child,
  strictV2StartupAcknowledgement,
  strictV2StartupWithAcknowledgement,
} from '../../src/services/strict-v2-startup-protocol.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const directories = new Set<string>();
let nextRoot = 0;
// Workers run TypeScript through vite-node, which transpiles their import graph on every spawn,
// and the full suite shares the CPU. The product's 5 s budget assumes compiled JavaScript, so
// children here get more time. Only a failing test waits for these limits.
const VITE_NODE_CHILD_MS = 30_000;
const NODE_CHILD_MS = 5_000;

function childResult(child: ChildProcess): Promise<unknown> {
  return new Promise((resolve) => {
    const onMessage = (message: unknown) => {
      if (!message || typeof message !== 'object' || !('result' in message)) return;
      child.off('message', onMessage);
      resolve(message);
    };
    child.on('message', onMessage);
  });
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'lc-v2-supervisor-'));
  directories.add(directory);
  const { db, input } = strictV2InitialFixture(join(directory, 'launch.db'));
  const snapshot = structuredClone(input.snapshot);
  const root = snapshot.run.root;
  root.id = `supervisor-root-${nextRoot++}`;
  const procedure = findProcedure('civil_ordinary');
  root.procedure_id = procedure.id;
  root.procedure_version = procedure.version;
  snapshot.run.procedure = procedure;
  snapshot.run.children[0] = { ...root, id: `${root.id}-1` };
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
      childId: `${root.id}-1`,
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
  return {
    db,
    path: join(directory, 'launch.db'),
    rootId: root.id,
    prepared: { snapshot, checkpoints, expectedStoredCapUsd: root.cost_cap_usd },
  };
}

async function interruptedResumeFixture() {
  const context = fixture();
  const inputPath = join(context.path, '..', 'prepared.json');
  writeFileSync(inputPath, JSON.stringify(context.prepared));
  const env = { ...process.env };
  delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
  delete env.LC_CONFIG_DEFAULT_PROVIDER;
  const initial = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
      fileURLToPath(new URL('./strict-v2-bootstrap-child-worker.ts', import.meta.url)),
      context.path,
      inputPath,
      'execute',
      '1',
    ],
    { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
  );
  const initialExit = once(initial, 'exit');
  try {
    await challengeStrictV2Child(
      initial,
      { rootId: context.rootId, generation: 1 },
      VITE_NODE_CHILD_MS,
    );
    expect(await initialExit).toEqual([0, null]);
    expect(
      context.db
        .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'success'")
        .pluck()
        .get(),
    ).toBeGreaterThan(0);
    const approval = {
      version: 2 as const,
      rootId: context.rootId,
      requestId: `settlement-${context.rootId}`,
      previewToken: prepareStrictV2MockResumePreview(context.db, context.rootId).previewToken,
      approvedCapUsd: 2,
      confirmCost: true as const,
      acknowledgeUncertainCharges: true as const,
    };
    return { ...context, approval };
  } catch (error) {
    context.db.close();
    throw error;
  } finally {
    if (initial.exitCode === null && initial.signalCode === null) initial.kill('SIGKILL');
    await initialExit;
  }
}

function redirectSupervisedChild(mode: 'normal' | 'kill' = 'normal') {
  const spawnWorker = exitWorker.spawnStrictV2HandshakenExitWorker;
  vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(
    (binding, command, args, options, _timeout, startup, gated, allowStop) => {
      const env = { ...process.env, ...options?.env };
      delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
      delete env.LC_CONFIG_DEFAULT_PROVIDER;
      const script = args[0]?.endsWith('strict-v2-mock-resume-process.js')
        ? '../../src/services/strict-v2-mock-resume-process.ts'
        : '../../src/services/strict-v2-supervised-child.ts';
      const child = spawnWorker(
        binding,
        command,
        [
          fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
          fileURLToPath(new URL(script, import.meta.url)),
        ],
        { ...options, env },
        VITE_NODE_CHILD_MS,
        startup,
        gated,
        allowStop,
      );
      if (mode === 'kill') {
        void child.handshake.then(
          async (identity) => {
            await strictV2StartupAcknowledgement(identity);
            child.stop('SIGKILL');
          },
          () => {},
        );
      }
      return child;
    },
  );
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 2 * VITE_NODE_CHILD_MS;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error('Budget race barrier timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.clear();
});

describe('strict v2 mock supervisor', () => {
  it.each([
    { first: 'launch', budget: 4, accepted: true },
    { first: 'resume', budget: 4, accepted: true },
    { first: 'launch', budget: 3, accepted: false },
    { first: 'resume', budget: 3, accepted: false },
  ])(
    'serializes pre-spawn admission and launch with $first first at budget $budget',
    async ({ first, budget, accepted }) => {
      const { db, path, rootId, prepared } = fixture();
      redirectSupervisedChild();
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', undefined);
      vi.stubEnv('LC_MOCK_INTERRUPT_AFTER_TURN', '1');
      vi.stubEnv('LC_MOCK_FAIL_AT', undefined);
      vi.stubEnv('LC_MOCK_TEST_GATE', undefined);
      let child: ChildProcess | undefined;
      let exited: Promise<unknown> | undefined;
      try {
        const initial = superviseStrictV2MockLaunch(new LaunchRegistry(), db, prepared, {
          settleAfterCleanExit: true,
        });
        expect(await initial.startup).toEqual({ status: 'accepted' });
        expect(await initial.done).toEqual({ status: 'settled', workerStatus: 'errored' });
        setAppState(db, 'config.global_budget_usd', String(budget));
        const preview = previewExperimentalMockResume(db, rootId);
        expect(preview.eligible).toBe(true);
        const approval = {
          version: 2 as const,
          rootId,
          requestId: 'mixed-prespawn-request',
          previewToken: preview.previewToken!,
          approvedCapUsd: preview.lifetimeCapUsd!,
          confirmCost: true as const,
          acknowledgeUncertainCharges: true as const,
        };
        const launchInput = structuredClone(prepared);
        const otherRoot = launchInput.snapshot.run.root;
        otherRoot.id = `${rootId}-other`;
        launchInput.snapshot.run.children[0].id = `${otherRoot.id}-1`;
        launchInput.checkpoints[0].childId = `${otherRoot.id}-1`;
        db.prepare(
          `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
             profile_json, cost_estimate_usd, cost_cap_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          otherRoot.id,
          otherRoot.case_id,
          otherRoot.procedure_id,
          String(otherRoot.procedure_version),
          otherRoot.n_runs,
          canonicalJson(otherRoot.axes),
          canonicalJson(otherRoot.profile),
          otherRoot.cost_estimate_usd,
          otherRoot.cost_cap_usd,
        );
        const directory = join(path, '..');
        const launchPath = join(directory, 'mixed-launch.json');
        const approvalPath = join(directory, 'mixed-approval.json');
        const locked = join(directory, 'mixed-locked');
        const release = join(directory, 'mixed-release');
        writeFileSync(launchPath, JSON.stringify(launchInput));
        writeFileSync(approvalPath, JSON.stringify(approval));
        child = spawn(
          process.execPath,
          [
            fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
            fileURLToPath(new URL('./strict-v2-prespawn-mixed-budget-worker.ts', import.meta.url)),
            path,
            first,
            launchPath,
            approvalPath,
            locked,
            release,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
        child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
        exited = once(child, 'close');
        await waitForFile(locked);
        const second = spawn(
          process.execPath,
          [
            fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
            fileURLToPath(new URL('./strict-v2-prespawn-mixed-budget-worker.ts', import.meta.url)),
            path,
            first === 'launch' ? 'resume' : 'launch',
            launchPath,
            approvalPath,
            '-',
            '-',
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let secondOut = '';
        let secondErr = '';
        second.stdout?.on('data', (chunk: Buffer) => (secondOut += chunk.toString()));
        second.stderr?.on('data', (chunk: Buffer) => (secondErr += chunk.toString()));
        const secondExited = once(second, 'close');
        try {
          await new Promise((resolve) => setTimeout(resolve, 150));
          expect(second.exitCode).toBeNull();
          writeFileSync(release, 'go');
          expect(await exited, stderr).toEqual([0, null]);
          expect(await secondExited, secondErr).toEqual([0, null]);
          const results = [JSON.parse(stdout), JSON.parse(secondOut)];
          const launch = results.find((result) => result.action === 'launch');
          const resume = results.find((result) => result.action === 'resume');
          expect(launch.accepted && resume.accepted).toBe(accepted);
          expect(launch.accepted || resume.accepted).toBe(true);
          expect(first === 'launch' ? launch.accepted : resume.accepted).toBe(true);
          expect(resume.code).toBe(resume.accepted ? 'accepted' : 'budget_exceeded');
          expect(resume.replayed).toBe(false);
          expect(resume.capability).toBe(resume.accepted);
          expect(sumRunningCaps(db)).toBe(accepted ? 4 : 2);
          expect(
            db
              .prepare('SELECT count(*) FROM strict_v2_spawn_capabilities WHERE root_id = ?')
              .pluck()
              .get(rootId),
          ).toBe(resume.accepted ? 1 : 0);
          expect(
            db
              .prepare('SELECT count(*) FROM strict_v2_attempts WHERE root_id = ?')
              .pluck()
              .get(rootId),
          ).toBe(resume.accepted ? 2 : 1);
          expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(otherRoot.id)).toBe(
            launch.accepted ? 'running' : 'pending',
          );
          expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
          expect(db.pragma('foreign_key_check')).toEqual([]);
        } finally {
          if (second.exitCode === null && second.signalCode === null) second.kill('SIGKILL');
          await secondExited;
        }
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        if (exited) await exited;
        vi.unstubAllEnvs();
        db.close();
      }
    },
    120_000,
  );

  it('retains an uncertain dispatched mock failure and refuses pre-spawn resume', async () => {
    const { db, rootId, prepared } = fixture();
    redirectSupervisedChild();
    vi.stubEnv('LC_MOCK_FAIL_AT', '2');
    vi.stubEnv('LC_MOCK_INTERRUPT_AFTER_TURN', undefined);
    vi.stubEnv('LC_MOCK_TEST_GATE', undefined);
    try {
      const launch = superviseStrictV2MockLaunch(new LaunchRegistry(), db, prepared, {
        settleAfterCleanExit: true,
      });
      expect(await launch.startup).toEqual({ status: 'accepted' });
      expect((await launch.done).status).toBe('reservation_retained');
      const phases = db
        .prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid')
        .pluck()
        .all();
      expect(phases).toContain('success');
      expect(phases.filter((phase) => phase === 'dispatch')).toHaveLength(2);
      expect(phases.filter((phase) => phase === 'success')).toHaveLength(1);
      expect(sumRunningCaps(db)).toBe(prepared.snapshot.run.root.cost_cap_usd);
      const preview = previewExperimentalMockResume(db, rootId);
      expect(preview.eligible).toBe(false);
      expect(
        db.prepare('SELECT count(*) FROM strict_v2_attempts WHERE root_id = ?').pluck().get(rootId),
      ).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      db.close();
    }
  }, 120_000);

  it('continues a real clean interruption through pre-spawn admission without repeated calls', async () => {
    const { db, rootId, prepared } = fixture();
    redirectSupervisedChild();
    vi.stubEnv('LC_MOCK_INTERRUPT_AFTER_TURN', '1');
    vi.stubEnv('LC_MOCK_FAIL_AT', undefined);
    vi.stubEnv('LC_MOCK_TEST_GATE', undefined);
    let resumed: ReturnType<typeof superviseStrictV2PrespawnOfflineMock> | undefined;
    try {
      const first = superviseStrictV2MockLaunch(new LaunchRegistry(), db, prepared, {
        settleAfterCleanExit: true,
      });
      expect(await first.startup).toEqual({ status: 'accepted' });
      expect(await first.done).toEqual({ status: 'settled', workerStatus: 'errored' });
      const successful = () =>
        db
          .prepare(
            "SELECT child_id, turn_ordinal, actor_index, call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
          )
          .all();
      const dispatches = () =>
        db
          .prepare(
            "SELECT child_id, turn_ordinal, actor_index, call_id FROM strict_v2_call_receipts WHERE phase = 'dispatch' ORDER BY rowid",
          )
          .all();
      const before = successful();
      const transcriptsBefore = db.prepare('SELECT * FROM transcripts ORDER BY rowid').all();
      const costsBefore = db.prepare('SELECT * FROM cost_events ORDER BY rowid').all();
      expect(before.length).toBeGreaterThan(0);
      expect(dispatches()).toEqual(before);
      expect(sumRunningCaps(db)).toBe(0);
      const preview = previewExperimentalMockResume(db, rootId);
      expect(preview).toMatchObject({ eligible: true, recordedSpendUsd: 0, generation: 2 });
      const terms = {
        version: 2 as const,
        rootId,
        requestId: 'real-interruption-prespawn',
        previewToken: preview.previewToken!,
        approvedCapUsd: preview.lifetimeCapUsd!,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const admitted = admitStrictV2MockPrespawn(db, terms);
      if (admitted.replayed || !admitted.capability) throw new Error('Admission failed');
      expect(sumRunningCaps(db)).toBe(terms.approvedCapUsd);
      expect(
        db
          .prepare(
            'SELECT state, worker_pid FROM strict_v2_attempts WHERE root_id = ? AND generation = 2',
          )
          .get(rootId),
      ).toEqual({ state: 'unbound', worker_pid: null });
      expect(admitStrictV2MockPrespawn(db, terms)).toEqual({
        replayed: true,
        receipt: admitted.receipt,
      });
      vi.stubEnv('LC_MOCK_INTERRUPT_AFTER_TURN', undefined);
      resumed = superviseStrictV2PrespawnOfflineMock(
        db,
        { rootId, generation: 2 },
        admitted.capability,
      );
      await resumed.ready;
      expect(await resumed.done).toEqual({ status: 'settled', workerStatus: 'completed' });
      const after = successful();
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after.length).toBeGreaterThan(before.length);
      expect(dispatches()).toEqual(after);
      expect(new Set(after.map((row) => JSON.stringify(row))).size).toBe(after.length);
      expect(
        db
          .prepare('SELECT * FROM transcripts ORDER BY rowid')
          .all()
          .slice(0, transcriptsBefore.length),
      ).toEqual(transcriptsBefore);
      expect(
        db.prepare('SELECT * FROM cost_events ORDER BY rowid').all().slice(0, costsBefore.length),
      ).toEqual(costsBefore);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(after.length);
      expect(db.prepare('SELECT count(*) FROM cost_events WHERE cost_usd != 0').pluck().get()).toBe(
        0,
      );
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(rootId)).toBe(
        'completed',
      );
      expect(admitStrictV2MockPrespawn(db, terms)).toEqual({
        replayed: true,
        receipt: admitted.receipt,
      });
      expect(
        db.prepare('SELECT count(*) FROM strict_v2_attempts WHERE root_id = ?').pluck().get(rootId),
      ).toBe(2);
    } finally {
      resumed?.stop();
      if (resumed) await resumed.done;
      vi.unstubAllEnvs();
      db.close();
    }
  }, 120_000);

  it('admits an offline resume before spawn and replays only its receipt', async () => {
    const { db, rootId, prepared } = fixture();
    redirectSupervisedChild();
    vi.stubEnv('LC_MOCK_INTERRUPT_AFTER_TURN', '1');
    vi.stubEnv('LC_MOCK_FAIL_AT', undefined);
    vi.stubEnv('LC_MOCK_TEST_GATE', undefined);
    try {
      const first = superviseStrictV2MockLaunch(new LaunchRegistry(), db, prepared, {
        settleAfterCleanExit: true,
      });
      expect(await first.startup).toEqual({ status: 'accepted' });
      expect(await first.done).toEqual({ status: 'settled', workerStatus: 'errored' });
      const preview = previewExperimentalMockResume(db, rootId);
      const approval = {
        version: 2 as const,
        rootId,
        requestId: 'mock-prespawn',
        previewToken: preview.previewToken!,
        approvedCapUsd: preview.lifetimeCapUsd!,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'openai');
      expect(() => admitStrictV2MockPrespawn(db, approval)).toThrow(/configuration unavailable/);
      expect(sumRunningCaps(db)).toBe(0);
      vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'mock');
      const admitted = admitStrictV2MockPrespawn(db, approval);
      expect(admitted).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2 },
        capability: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(sumRunningCaps(db)).toBe(approval.approvedCapUsd);
      vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'openai');
      expect(admitStrictV2MockPrespawn(db, approval)).toEqual({
        replayed: true,
        receipt: admitted.receipt,
      });
    } finally {
      vi.unstubAllEnvs();
      db.close();
    }
  }, 120_000);

  it('settles a clean interruption and resumes in a new supervised process without replaying calls', async () => {
    const { db, rootId, prepared } = fixture();
    redirectSupervisedChild();
    vi.stubEnv('LC_MOCK_INTERRUPT_AFTER_TURN', '1');
    vi.stubEnv('LC_MOCK_FAIL_AT', undefined);
    vi.stubEnv('LC_MOCK_TEST_GATE', undefined);
    try {
      const first = superviseStrictV2MockLaunch(new LaunchRegistry(), db, prepared, {
        settleAfterCleanExit: true,
      });
      expect(await first.startup).toEqual({ status: 'accepted' });
      expect(await first.done).toEqual({ status: 'settled', workerStatus: 'errored' });
      expect(sumRunningCaps(db)).toBe(0);
      const before = db
        .prepare(
          "SELECT child_id, turn_ordinal, actor_index FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .all();
      expect(before.length).toBeGreaterThan(0);
      const preview = previewExperimentalMockResume(db, rootId);
      expect(preview).toMatchObject({ eligible: true, recordedSpendUsd: 0, generation: 2 });
      vi.stubEnv('LC_MOCK_INTERRUPT_AFTER_TURN', undefined);
      const second = superviseStrictV2MockResume(
        new LaunchRegistry(),
        db,
        {
          version: 2,
          rootId,
          requestId: 'clean-supervised-resume',
          previewToken: preview.previewToken!,
          approvedCapUsd: preview.lifetimeCapUsd!,
          confirmCost: true,
          acknowledgeUncertainCharges: true,
        },
        2,
        { settleAfterCleanExit: true },
      );
      expect(await second.startup).toEqual({ status: 'accepted' });
      expect(await second.done).toEqual({ status: 'settled', workerStatus: 'completed' });
      const after = db
        .prepare(
          "SELECT child_id, turn_ordinal, actor_index FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .all();
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after.length).toBeGreaterThan(before.length);
      expect(new Set(after.map((row) => JSON.stringify(row))).size).toBe(after.length);
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(rootId)).toBe(
        'completed',
      );
      expect(
        db
          .prepare('SELECT count(*) FROM cost_events WHERE run_id = ? AND cost_usd != 0')
          .pluck()
          .get(`${rootId}-1`),
      ).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      db.close();
    }
  }, 120_000);

  it('settles a startup graceful stop only after the real child drains and exits', async () => {
    const { db, rootId, prepared } = fixture();
    const spawnWorker = exitWorker.spawnStrictV2HandshakenExitWorker;
    vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(
      (binding, command, _args, options, timeout, startup, gated, allowStop) => {
        const child = spawnWorker(
          binding,
          command,
          [
            fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
            fileURLToPath(
              new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url),
            ),
          ],
          options,
          timeout,
          startup,
          gated,
          allowStop,
        );
        child.stop();
        return child;
      },
    );
    try {
      const registry = new LaunchRegistry();
      const worker = superviseStrictV2MockLaunch(registry, db, prepared, {
        settleAfterCleanExit: true,
      });
      expect(await worker.startup).toEqual({ status: 'accepted' });
      expect(await worker.done).toEqual({ status: 'settled', workerStatus: 'stopped' });
      expect(registry.has(rootId)).toBe(false);
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('drained');
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(rootId)).toBe(
        'stopped',
      );
      expect(sumRunningCaps(db)).toBe(0);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'drain'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  }, 120_000);

  it('retains the cap when an exited stopped child cannot durably publish its drain', async () => {
    const { db, rootId, prepared } = fixture();
    const spawnWorker = exitWorker.spawnStrictV2HandshakenExitWorker;
    vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(
      (binding, command, _args, options, timeout, startup, gated, allowStop) => {
        const child = spawnWorker(
          binding,
          command,
          [
            fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
            fileURLToPath(
              new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url),
            ),
          ],
          options,
          timeout,
          startup,
          gated,
          allowStop,
        );
        child.stop();
        return child;
      },
    );
    db.exec(`CREATE TRIGGER reject_test_drain BEFORE INSERT ON strict_v2_journal
      WHEN NEW.operation_type = 'drain' BEGIN SELECT RAISE(ABORT, 'drain unavailable'); END`);
    try {
      const worker = superviseStrictV2MockLaunch(new LaunchRegistry(), db, prepared, {
        settleAfterCleanExit: true,
      });
      expect(await worker.startup).toEqual({ status: 'accepted' });
      expect(await worker.done).toEqual({ status: 'reservation_retained', reason: 'child_failed' });
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(rootId)).toBe(
        'running',
      );
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  }, 120_000);

  it('registers before startup and stop before startup leaves no reservation', async () => {
    const { db, rootId, prepared } = fixture();
    try {
      const registry = new LaunchRegistry();
      const worker = superviseStrictV2MockLaunch(registry, db, prepared);
      expect(registry.has(rootId)).toBe(true);
      expect(() => superviseStrictV2MockLaunch(registry, db, prepared)).toThrow(/already active/);
      worker.stop();
      expect(await worker.startup).toEqual({ status: 'unknown' });
      expect(await worker.done).toEqual({ status: 'reservation_retained', reason: 'stopped' });
      expect(registry.has(rootId)).toBe(false);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
      expect(sumRunningCaps(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it.each([
    ['accepted', `process.send({ ...binding, status: 'accepted' });`, { status: 'accepted' }],
    [
      'budget refusal',
      `process.send({ ...binding, status: 'rejected', code: 'budget_exceeded' });`,
      { status: 'rejected', code: 'budget_exceeded' },
    ],
  ])(
    'authenticates a child %s acknowledgement',
    async (_name, send, expected) => {
      const script = `
      const crypto = require('node:crypto');
      const startup = 'legal-council-strict-v2-startup-1';
      const protocol = 'legal-council-strict-v2-handshake-1';
      process.once('message', () => {
        process.once('message', (challenge) => {
          const digest = (...parts) => crypto.createHash('sha256')
            .update(JSON.stringify([protocol, ...parts])).digest('hex');
          const { pid, rootId, generation } = challenge;
          const binding = {
            protocol: 'legal-council-strict-v2-admission-1', pid, rootId, generation,
            processIdentity: digest('process', pid, rootId, generation, challenge.challenge),
            handshakeId: digest('handshake', pid, rootId, generation, challenge.challenge),
          };
          process.send({ ...challenge, kind: 'response' }, () => {
            process.once('message', () => { ${send} });
          });
        });
        process.send({ protocol: startup, kind: 'handshake-ready', pid: process.pid });
      });
      process.send({ protocol: startup, kind: 'startup-ready', pid: process.pid });
      setInterval(() => {}, 1000);
    `;
      const child = spawn(process.execPath, ['-e', script], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      const exited = once(child, 'exit');
      try {
        const evidence = await startStrictV2Child(
          child,
          { failed: false, exited: false, stopRequested: false },
          strictV2StartupWithAcknowledgement({}),
          { rootId: `ack-${nextRoot++}`, generation: 1 },
          NODE_CHILD_MS,
        );
        child.send({ kind: 'start' });
        expect(await strictV2StartupAcknowledgement(evidence)).toEqual(expected);
      } finally {
        child.kill('SIGKILL');
        await exited;
      }
    },
    30_000,
  );

  it.each([
    ['wrong handshake', `process.send({ ...binding, handshakeId: 'wrong', status: 'accepted' });`],
    ['wrong root', `process.send({ ...binding, rootId: 'wrong', status: 'accepted' });`],
    ['unknown refusal', `process.send({ ...binding, status: 'rejected', code: 'other' });`],
    ['disconnect', `process.disconnect();`],
    ['silence', ''],
  ])(
    'rejects %s rather than guessing a reservation outcome',
    async (_name, send) => {
      const script = `
      const crypto = require('node:crypto');
      const startup = 'legal-council-strict-v2-startup-1';
      const protocol = 'legal-council-strict-v2-handshake-1';
      process.once('message', () => {
        process.once('message', (challenge) => {
          const digest = (...parts) => crypto.createHash('sha256')
            .update(JSON.stringify([protocol, ...parts])).digest('hex');
          const { pid, rootId, generation } = challenge;
          const binding = {
            protocol: 'legal-council-strict-v2-admission-1', pid, rootId, generation,
            processIdentity: digest('process', pid, rootId, generation, challenge.challenge),
            handshakeId: digest('handshake', pid, rootId, generation, challenge.challenge),
          };
          process.send({ ...challenge, kind: 'response' }, () => {
            process.once('message', () => { ${send} });
          });
        });
        process.send({ protocol: startup, kind: 'handshake-ready', pid: process.pid });
      });
      process.send({ protocol: startup, kind: 'startup-ready', pid: process.pid });
      setInterval(() => {}, 1000);
    `;
      const child = spawn(process.execPath, ['-e', script], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      const exited = once(child, 'exit');
      try {
        const evidence = await startStrictV2Child(
          child,
          { failed: false, exited: false, stopRequested: false },
          strictV2StartupWithAcknowledgement({}),
          { rootId: `ack-bad-${nextRoot++}`, generation: 1 },
          NODE_CHILD_MS,
        );
        child.send({ kind: 'start' });
        await expect(strictV2StartupAcknowledgement(evidence)).rejects.toThrow(/acknowledgement/);
      } finally {
        child.kill('SIGKILL');
        await exited;
      }
    },
    30_000,
  );

  it('refuses a non-mock snapshot without creating a worker', () => {
    const { db, prepared } = fixture();
    try {
      prepared.snapshot.run.provider.provider = 'openai';
      expect(() => superviseStrictV2MockLaunch(new LaunchRegistry(), db, prepared)).toThrow();
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('registers a resume before startup and stops without admitting', async () => {
    const { db, rootId } = fixture();
    try {
      const registry = new LaunchRegistry();
      const approval = {
        version: 2 as const,
        rootId,
        requestId: 'stopped-before-start',
        previewToken: 'not-used',
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const worker = superviseStrictV2MockResume(registry, db, approval, 2);
      expect(registry.has(rootId)).toBe(true);
      expect(() => superviseStrictV2MockResume(registry, db, approval, 2)).toThrow(
        /already active/,
      );
      worker.stop();
      expect(await worker.done).toEqual({ status: 'reservation_retained', reason: 'stopped' });
      expect(registry.has(rootId)).toBe(false);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('integrates mock preview, admission and continuation without replaying successful calls', async () => {
    const { db, rootId, approval } = await interruptedResumeFixture();
    redirectSupervisedChild();
    try {
      const before = db
        .prepare(
          "SELECT child_id, turn_ordinal, actor_index, call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .all();
      const preview = previewExperimentalMockResume(db, rootId);
      expect(preview).toMatchObject({
        eligible: true,
        generation: 2,
        recordedSpendUsd: 0,
        lifetimeCapUsd: 2,
        previewToken: approval.previewToken,
      });
      expect(previewResume(db, rootId)).toMatchObject({ eligible: false, preview_token: null });
      const { version: _version, rootId: _rootId, ...submitted } = approval;
      const started = await startExperimentalMockResume(
        db,
        rootId,
        submitted,
        new LaunchRegistry(),
      );
      expect(started.status).toBe('started');
      if (started.status !== 'started') throw new Error('Expected a started worker');
      expect(await started.done).toEqual({
        status: 'reservation_retained',
        reason: 'child_exited',
      });
      const after = db
        .prepare(
          "SELECT child_id, turn_ordinal, actor_index, call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .all();
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after.length).toBeGreaterThan(before.length);
      const identities = after.map((row) => JSON.stringify(row));
      expect(new Set(identities).size).toBe(identities.length);
      expect(sumRunningCaps(db)).toBe(2);
      const replay = await startExperimentalMockResume(db, rootId, submitted, new LaunchRegistry());
      expect(replay).toMatchObject({
        status: 'existing_unverified',
        decision: { decision: 'accepted', generation: 2 },
      });
      await expect(
        startExperimentalMockResume(
          db,
          rootId,
          { ...submitted, approvedCapUsd: 1 },
          new LaunchRegistry(),
        ),
      ).rejects.toThrow(/different approval terms/);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
    } finally {
      db.close();
    }
  }, 120_000);

  it('settles an integrated mock resume only after the child exits and drains', async () => {
    const { db, rootId, approval } = await interruptedResumeFixture();
    redirectSupervisedChild();
    try {
      const before = db
        .prepare(
          "SELECT child_id, turn_ordinal, actor_index, call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .all();
      const { version: _version, rootId: _rootId, ...submitted } = approval;
      const registry = new LaunchRegistry();
      const started = await startExperimentalMockResume(db, rootId, submitted, registry, {
        settleAfterCleanExit: true,
      });
      expect(started.status).toBe('started');
      if (started.status !== 'started') throw new Error('Expected a started worker');
      expect(await started.done).toEqual({ status: 'settled', workerStatus: 'completed' });
      const after = db
        .prepare(
          "SELECT child_id, turn_ordinal, actor_index, call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .all();
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after.length).toBeGreaterThan(before.length);
      expect(new Set(after.map((row) => JSON.stringify(row))).size).toBe(after.length);
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(rootId)).toBe(
        'completed',
      );
      expect(sumRunningCaps(db)).toBe(0);
      expect(
        db.prepare('SELECT generation FROM strict_v2_final_settlements').pluck().all(),
      ).toEqual([2]);
      expect(await startExperimentalMockResume(db, rootId, submitted, registry)).toMatchObject({
        status: 'existing_unverified',
        decision: { decision: 'accepted', generation: 2 },
      });
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
    } finally {
      db.close();
    }
  }, 120_000);

  it('refuses stale previews without starting or recording admission', async () => {
    const { db, rootId, approval } = await interruptedResumeFixture();
    try {
      const { version: _version, rootId: _rootId, ...submitted } = approval;
      setAppState(db, 'config.global_budget_usd', '3');
      await expect(
        startExperimentalMockResume(db, rootId, submitted, new LaunchRegistry()),
      ).rejects.toThrow(/stale or ineligible/);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  }, 120_000);

  it('retains an unknown startup across registries for the same database and root', async () => {
    const { db, rootId, approval } = await interruptedResumeFixture();
    try {
      const done = Promise.resolve({
        status: 'reservation_retained' as const,
        reason: 'startup_failed' as const,
      });
      const stop = vi.fn();
      const spawnResume = vi.spyOn(supervisor, 'superviseStrictV2MockResume').mockReturnValue({
        startup: Promise.resolve({ status: 'unknown' }),
        done,
        stop,
      });
      const registry = new LaunchRegistry();
      const { version: _version, rootId: _rootId, ...submitted } = approval;
      const result = await startExperimentalMockResume(db, rootId, submitted, registry);
      expect(result).toEqual({ status: 'outcome_unknown', done, stop });
      await expect(startExperimentalMockResume(db, rootId, submitted, registry)).rejects.toThrow(
        /outcome is unknown/,
      );
      await expect(
        startExperimentalMockResume(
          db,
          rootId,
          { ...submitted, requestId: 'another-request' },
          new LaunchRegistry(),
        ),
      ).rejects.toThrow(/outcome is unknown/);
      await expect(
        startExperimentalConfiguredResume(
          db,
          rootId,
          { ...submitted, requestId: 'configured-after-mock' },
          new LaunchRegistry(),
          '',
          { tokensPerByte: 1, framingTokens: 100 },
        ),
      ).rejects.toThrow(/outcome is unknown/);
      expect(spawnResume).toHaveBeenCalledTimes(1);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(0);
      expect(
        closeExperimentalMockResumeRequest(db, rootId, {
          ...submitted,
          requestId: 'another-request',
        }),
      ).toMatchObject({
        status: 'recorded',
        receipt: { decision: 'rejected', code: 'admission_unavailable' },
      });
      await expect(
        startExperimentalMockResume(
          db,
          rootId,
          { ...submitted, requestId: 'third-request' },
          registry,
        ),
      ).rejects.toThrow(/outcome is unknown/);
      expect(closeExperimentalMockResumeRequest(db, rootId, submitted)).toMatchObject({
        status: 'recorded',
        admissionAllowed: false,
        receipt: { decision: 'rejected', code: 'admission_unavailable' },
      });
      expect(await startExperimentalMockResume(db, rootId, submitted, registry)).toMatchObject({
        status: 'existing_unverified',
        decision: { decision: 'rejected', code: 'admission_unavailable' },
      });
      expect(
        admitExperimentalStrictV2(
          db,
          approval,
          {
            compatibility: {
              engineRevision: 'strict-worker-v1',
              pricingVersion: 'token-v1',
              credentialScope: '',
            },
            validate: validateStrictV2History,
            generations: {
              replay: replayStrictV2Generations,
              verify: verifyStrictV2GenerationHistory,
            },
            owner: { processIdentity: 'late-worker', handshakeNonceId: 'late-handshake' },
            operationId: 'late-admission',
          },
          readStrictV2AdmissionBudget,
        ),
      ).toMatchObject({
        replayed: true,
        receipt: { decision: 'rejected', code: 'admission_unavailable' },
      });
      expect(
        await startExperimentalMockResume(db, rootId, submitted, new LaunchRegistry()),
      ).toMatchObject({
        status: 'existing_unverified',
        decision: { decision: 'rejected', code: 'admission_unavailable' },
      });
      const refreshed = previewExperimentalMockResume(db, rootId);
      expect(refreshed.eligible).toBe(true);
      if (!refreshed.previewToken) throw new Error('Expected refreshed preview');
      expect(
        await startExperimentalMockResume(
          db,
          rootId,
          { ...submitted, requestId: 'third-request', previewToken: refreshed.previewToken },
          new LaunchRegistry(),
        ),
      ).toEqual({ status: 'outcome_unknown', done, stop });
      expect(spawnResume).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  }, 120_000);

  it('keeps an unknown startup blocked when reconciliation sees unverified evidence', async () => {
    const { db, rootId, approval } = await interruptedResumeFixture();
    try {
      const done = Promise.resolve({
        status: 'reservation_retained' as const,
        reason: 'startup_failed' as const,
      });
      vi.spyOn(supervisor, 'superviseStrictV2MockResume').mockReturnValue({
        startup: Promise.resolve({ status: 'unknown' }),
        done,
        stop: vi.fn(),
      });
      const { version: _version, rootId: _rootId, ...submitted } = approval;
      expect(
        await startExperimentalMockResume(db, rootId, submitted, new LaunchRegistry()),
      ).toMatchObject({ status: 'outcome_unknown' });
      insertExperimentalReceipt(db, {
        approval,
        decision: 'rejected',
        code: 'admission_unavailable',
        generation: null,
        decidedAt: new Date().toISOString(),
      });
      expect(closeExperimentalMockResumeRequest(db, rootId, submitted)).toEqual({
        status: 'unverified',
        admissionAllowed: false,
      });
      await expect(
        startExperimentalMockResume(
          db,
          rootId,
          { ...submitted, requestId: 'another-request' },
          new LaunchRegistry(),
        ),
      ).rejects.toThrow(/outcome is unknown/);
    } finally {
      db.close();
    }
  }, 120_000);

  it.each([
    ['opted in', { settleAfterCleanExit: true as const }, true],
    ['not opted in', undefined, false],
  ])(
    'handles a completed resumed child when %s',
    async (_label, options, settles) => {
      const { db, rootId, approval } = await interruptedResumeFixture();
      redirectSupervisedChild();
      try {
        const registry = new LaunchRegistry();
        const worker = superviseStrictV2MockResume(registry, db, approval, 2, options);
        expect(await worker.startup).toEqual({ status: 'accepted' });
        expect(await worker.done).toEqual(
          settles
            ? { status: 'settled', workerStatus: 'completed' }
            : { status: 'reservation_retained', reason: 'child_exited' },
        );
        expect(registry.has(rootId)).toBe(false);
        expect(
          db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
        ).toEqual([
          { generation: 1, state: 'drained' },
          { generation: 2, state: 'drained' },
        ]);
        expect(
          db
            .prepare(
              "SELECT count(*) FROM strict_v2_call_receipts WHERE generation = 2 AND phase = 'success'",
            )
            .pluck()
            .get(),
        ).toBeGreaterThan(0);
        expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(rootId)).toBe(
          settles ? 'completed' : 'running',
        );
        expect(sumRunningCaps(db)).toBe(settles ? 0 : 2);
        expect(
          db.prepare('SELECT generation FROM strict_v2_final_settlements').pluck().all(),
        ).toEqual(settles ? [2] : []);
      } finally {
        db.close();
      }
    },
    120_000,
  );

  it('retains the resumed cap after a forced child exit', async () => {
    const { db, rootId, approval } = await interruptedResumeFixture();
    redirectSupervisedChild('kill');
    try {
      const worker = superviseStrictV2MockResume(new LaunchRegistry(), db, approval, 2, {
        settleAfterCleanExit: true,
      });
      expect(await worker.startup).toEqual({ status: 'accepted' });
      expect(await worker.done).toEqual({ status: 'reservation_retained', reason: 'child_failed' });
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(rootId)).toBe(
        'running',
      );
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  }, 120_000);

  it('retains the resumed cap when final settlement cannot commit', async () => {
    const { db, rootId, approval } = await interruptedResumeFixture();
    redirectSupervisedChild();
    db.exec(`CREATE TRIGGER reject_test_settlement BEFORE INSERT ON strict_v2_final_settlements
      BEGIN SELECT RAISE(ABORT, 'settlement unavailable'); END`);
    try {
      const worker = superviseStrictV2MockResume(new LaunchRegistry(), db, approval, 2, {
        settleAfterCleanExit: true,
      });
      expect(await worker.startup).toEqual({ status: 'accepted' });
      expect(await worker.done).toEqual({
        status: 'reservation_retained',
        reason: 'settlement_unconfirmed',
      });
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('drained');
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(rootId)).toBe(
        'running',
      );
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  }, 120_000);

  it('hands a private startup message to the child before the identity challenge', async () => {
    const { db, path, rootId, prepared } = fixture();
    const env = { ...process.env };
    delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
    delete env.LC_CONFIG_DEFAULT_PROVIDER;
    const child = spawnStrictV2HandshakenExitWorker(
      { rootId, generation: 1 },
      process.execPath,
      [
        fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
        fileURLToPath(new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url)),
      ],
      { env },
      VITE_NODE_CHILD_MS,
      { databasePath: path, prepared },
      true,
    );
    try {
      const evidence = await child.handshake;
      expect(await child.exited).toMatchObject({
        rootId,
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
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(rootId)).toBe(
        'running',
      );
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      child.stop('SIGKILL');
      await child.exited;
      db.close();
    }
  }, 60_000);

  it('delivers a startup stop to the real worker and retains its reservation', async () => {
    const { db, path, rootId, prepared } = fixture();
    const env = { ...process.env };
    delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
    delete env.LC_CONFIG_DEFAULT_PROVIDER;
    const child = spawnStrictV2HandshakenExitWorker(
      { rootId, generation: 1 },
      process.execPath,
      [
        fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
        fileURLToPath(new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url)),
      ],
      { env },
      VITE_NODE_CHILD_MS,
      { databasePath: path, prepared },
      true,
    );
    try {
      expect(child.stop()).toBe(true);
      await child.handshake;
      expect(await child.exited).toBeNull();
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('drained');
      const checkpoint = db
        .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints WHERE root_id = ?')
        .pluck()
        .get(rootId) as Buffer;
      expect(JSON.parse(checkpoint.toString()).terminal.status).toBe('stopped');
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(rootId)).toBe(
        'running',
      );
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      child.stop('SIGKILL');
      await child.exited;
      db.close();
    }
  }, 60_000);

  it('admits and runs a clean mock resume under the handshaken child identity', async () => {
    const { db, path, rootId, prepared } = fixture();
    const directory = join(path, '..');
    const inputPath = join(directory, 'prepared.json');
    writeFileSync(inputPath, JSON.stringify(prepared));
    const env = { ...process.env };
    delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
    delete env.LC_CONFIG_DEFAULT_PROVIDER;
    const initial = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
        fileURLToPath(new URL('./strict-v2-bootstrap-child-worker.ts', import.meta.url)),
        path,
        inputPath,
        'execute',
        '1',
      ],
      { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    );
    let resumed: ReturnType<typeof spawnStrictV2HandshakenExitWorker> | undefined;
    const initialExit = once(initial, 'exit');
    try {
      const first = await challengeStrictV2Child(
        initial,
        { rootId, generation: 1 },
        VITE_NODE_CHILD_MS,
      );
      expect(await initialExit).toEqual([0, null]);
      const priorCalls = db
        .prepare(
          "SELECT call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .pluck()
        .all();
      expect(priorCalls.length).toBeGreaterThan(0);
      const approval = {
        version: 2 as const,
        rootId,
        requestId: 'supervised-resume',
        previewToken: prepareStrictV2MockResumePreview(db, rootId).previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const lock = claimStrictV2Execution(db, rootId);
      const approvalPath = join(directory, 'blocked-approval.json');
      writeFileSync(approvalPath, JSON.stringify(approval));
      const blocked = spawn(
        process.execPath,
        [
          fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
          fileURLToPath(new URL('./strict-v2-resume-child-worker.ts', import.meta.url)),
          path,
          approvalPath,
        ],
        { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
      );
      const blockedExit = once(blocked, 'exit');
      const blockedResult = childResult(blocked);
      try {
        await challengeStrictV2Child(blocked, { rootId, generation: 2 }, VITE_NODE_CHILD_MS);
        expect(await blockedResult).toMatchObject({ result: 'refused' });
        expect(await blockedExit).toEqual([0, null]);
        expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
        expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(0);
      } finally {
        if (blocked.exitCode === null && blocked.signalCode === null) blocked.kill('SIGKILL');
        await blockedExit;
        lock.release();
      }
      resumed = spawnStrictV2HandshakenExitWorker(
        { rootId, generation: 2 },
        process.execPath,
        [
          fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
          fileURLToPath(
            new URL('../../src/services/strict-v2-mock-resume-process.ts', import.meta.url),
          ),
        ],
        { env },
        VITE_NODE_CHILD_MS,
        { databasePath: path, approval, generation: 2 },
        true,
      );
      const second = await resumed.handshake;
      expect(await resumed.exited).toMatchObject({
        workerPid: second.pid,
        processIdentity: second.processIdentity,
        handshakeNonceId: second.handshakeId,
      });
      expect(
        db
          .prepare(
            'SELECT generation, worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts ORDER BY generation',
          )
          .all(),
      ).toEqual([
        {
          generation: 1,
          worker_pid: first.pid,
          process_identity: first.processIdentity,
          handshake_nonce_id: first.handshakeId,
          state: 'drained',
        },
        {
          generation: 2,
          worker_pid: second.pid,
          process_identity: second.processIdentity,
          handshake_nonce_id: second.handshakeId,
          state: 'drained',
        },
      ]);
      expect(
        db
          .prepare(
            "SELECT call_id FROM strict_v2_call_receipts WHERE generation = 1 AND phase = 'success' ORDER BY rowid",
          )
          .pluck()
          .all(),
      ).toEqual(priorCalls);
      expect(
        db
          .prepare(
            "SELECT count(*) FROM strict_v2_call_receipts WHERE generation = 2 AND phase = 'success'",
          )
          .pluck()
          .get(),
      ).toBeGreaterThan(0);
      expect(db.prepare('SELECT decision FROM strict_v2_resume_decisions').pluck().get()).toBe(
        'accepted',
      );
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(rootId)).toBe(
        'running',
      );
      const claim = claimStrictV2Execution(db, rootId);
      claim.release();
      const callsAfterResume = db
        .prepare('SELECT count(*) FROM strict_v2_call_receipts')
        .pluck()
        .get();
      const replayApprovalPath = join(directory, 'approval.json');
      writeFileSync(replayApprovalPath, JSON.stringify(approval));
      const replay = spawn(
        process.execPath,
        [
          fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
          fileURLToPath(new URL('./strict-v2-resume-child-worker.ts', import.meta.url)),
          path,
          replayApprovalPath,
        ],
        { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
      );
      const replayExit = once(replay, 'exit');
      const replayResult = childResult(replay);
      await challengeStrictV2Child(replay, { rootId, generation: 2 }, VITE_NODE_CHILD_MS);
      expect(await replayResult).toMatchObject({ result: 'undrained' });
      expect(await replayExit).toEqual([0, null]);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(
        callsAfterResume,
      );
    } finally {
      if (initial.exitCode === null && initial.signalCode === null) initial.kill('SIGKILL');
      await initialExit;
      resumed?.stop('SIGKILL');
      if (resumed) await resumed.exited;
      db.close();
    }
  }, 120_000);

  it('refuses changed provider configuration without creating a reservation', async () => {
    const { db, path, rootId, prepared } = fixture();
    setAppState(db, 'config.default_provider', 'openai');
    const env = { ...process.env };
    delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
    delete env.LC_CONFIG_DEFAULT_PROVIDER;
    const child = spawnStrictV2HandshakenExitWorker(
      { rootId, generation: 1 },
      process.execPath,
      [
        fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
        fileURLToPath(new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url)),
      ],
      { env },
      VITE_NODE_CHILD_MS,
      { databasePath: path, prepared },
      true,
    );
    try {
      await child.handshake;
      expect(await child.exited).toBeNull();
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
      expect(sumRunningCaps(db)).toBe(0);
    } finally {
      child.stop('SIGKILL');
      await child.exited;
      db.close();
    }
  }, 60_000);

  it('waits for each delayed readiness signal before sending startup or challenge', async () => {
    const script = `
      const protocol = 'legal-council-strict-v2-startup-1';
      setTimeout(() => {
        process.once('message', (startup) => {
          if (startup.value !== 'expected') return process.exit(1);
          setTimeout(() => {
            process.once('message', (challenge) => {
              process.send({ ...challenge, kind: 'response' }, () => {
                setTimeout(() => process.disconnect(), 25);
              });
            });
            process.send({ protocol, kind: 'handshake-ready', pid: process.pid });
          }, 100);
        });
        process.send({ protocol, kind: 'startup-ready', pid: process.pid });
      }, 100);
    `;
    const child = spawnStrictV2HandshakenExitWorker(
      { rootId: `delayed-${nextRoot++}`, generation: 1 },
      process.execPath,
      ['-e', script],
      {},
      NODE_CHILD_MS,
      { value: 'expected' },
    );
    try {
      const evidence = await child.handshake;
      expect(await child.exited).toMatchObject({
        workerPid: evidence.pid,
        handshakeNonceId: evidence.handshakeId,
      });
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  }, 30_000);

  it.each([
    // Silence is the one case where the startup timeout is the outcome under test.
    ['silent', 'setInterval(() => {}, 1000)', /startup timed out/, 500],
    [
      'wrong identity',
      `process.send({ protocol: 'legal-council-strict-v2-startup-1',
        kind: 'startup-ready', pid: process.pid + 1 }); setInterval(() => {}, 1000)`,
      /readiness rejected/,
      NODE_CHILD_MS,
    ],
    [
      'wrong phase',
      `process.send({ protocol: 'legal-council-strict-v2-startup-1',
        kind: 'handshake-ready', pid: process.pid }); setInterval(() => {}, 1000)`,
      /readiness rejected/,
      NODE_CHILD_MS,
    ],
    [
      'disconnect',
      'process.disconnect(); setInterval(() => {}, 1000)',
      /startup disconnected/,
      NODE_CHILD_MS,
    ],
  ])(
    'rejects %s startup without issuing exit authorization',
    async (_name, script, error, timeoutMs) => {
      const child = spawnStrictV2HandshakenExitWorker(
        { rootId: `failed-startup-${nextRoot++}`, generation: 1 },
        process.execPath,
        ['-e', script],
        {},
        timeoutMs,
        { value: 'expected' },
      );
      try {
        await expect(child.handshake).rejects.toThrow(error);
        expect(await child.exited).toBeNull();
      } finally {
        child.stop('SIGKILL');
        await child.exited;
      }
    },
    30_000,
  );
});
