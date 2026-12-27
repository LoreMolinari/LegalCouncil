import { describe, expect, it, vi, afterEach } from 'vitest';
import { workerIdentity, workerWrites } from './strict-worker-fixture.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import {
  runStrictWorker,
  STRICT_ENGINE_REVISION,
  type StrictTrustedService,
} from '../../src/engine/strict-worker.js';
import type {
  ChildCheckpoint,
  LoadedRun,
  RunSnapshot,
  RunStore,
  Write,
} from '../../src/types/run-store.js';
import { clearDraining } from '../../src/engine/strict-worker-transport.js';

// Reset the global draining flag between tests so each test starts clean.
afterEach(() => clearDraining());
import type { RunConfig } from '../../src/types/engine.js';

// A small stateful store exercises the worker guard, not the SQLite lease or production launch.
function fixture(rootId = 'lease-root'): {
  store: RunStore;
  view: LoadedRun;
  operations: string[];
} {
  const root: RunConfig = {
    id: rootId,
    case_id: 'case',
    procedure_id: 'p',
    procedure_version: 1,
    n_runs: 1,
    profile: {
      fidelity: 'full',
      medium: 'written',
      judge_role: 'active',
      evidence_contest: false,
      length: 'standard',
    },
    axes: [],
    name: 'run',
    cost_estimate_usd: 1,
    cost_cap_usd: 10,
    status: 'running',
    started_at: null,
    completed_at: null,
    total_spend_usd: 0,
  };
  const child = { ...root, id: 'child' };
  const snapshot: RunSnapshot = {
    version: 1,
    engineRevision: STRICT_ENGINE_REVISION,
    root,
    children: [child],
    procedure: {
      id: 'p',
      version: 1,
      label_it: 'P',
      roles: [{ id: 'a', kind: 'judge', selectable: true }],
      phases: [
        {
          id: 'phase',
          medium: 'written',
          turns: [
            { actor: 'a', act: 'plea' },
            { actor: 'a', act: 'second' },
          ],
        },
      ],
      outcome: { raw: 'x' },
    },
    dossier: {
      id: 'd',
      case_id: 'case',
      facts: 'facts',
      issues: '',
      timeline: '',
      finalized: true,
    },
    provider: {
      provider: 'openai',
      baseUrl: 'https://example.test',
      model: 'm',
      maxTokens: 100,
      maxTokensField: 'max_tokens',
      temperature: null,
      stream: false,
      streamUsage: false,
      timeoutMs: 1000,
      extraBody: {},
      credentialScope: 'scope',
    },
    pricing: {},
  };
  const state = createMachineState(snapshot.procedure, child.profile, child.axes);
  const cp: ChildCheckpoint = {
    version: 1,
    childId: child.id,
    revision: 1,
    machine: {
      position: state.position,
      status: 'running',
      turnResults: state.turnResults,
      phaseSummary: state.phaseSummary,
      error: null,
      turnsTaken: 0,
    },
    openTurn: null,
    terminal: null,
  };
  const view = { snapshot, children: [cp], recordedSpendUsd: 0 };
  const operations: string[] = [];
  function change(
    write: Write,
    operation: string,
    fn: (cp: ChildCheckpoint) => void,
  ): ChildCheckpoint {
    const cp = view.children.find((child) => child.childId === write.childId)!;
    expect(write.lease).toEqual({ rootId: root.id, epoch: 1 });
    expect(write.expectedRevision).toBe(cp.revision);
    fn(cp);
    cp.revision++;
    operations.push(operation);
    return structuredClone(cp);
  }
  const store: RunStore = {
    createSnapshot() {
      throw new Error('not used');
    },
    load() {
      return structuredClone(view);
    },
    openTurn(write, machine, turn) {
      return change(write, 'open', (cp) => {
        cp.machine = machine;
        cp.openTurn = turn;
      });
    },
    dispatchActor(write, i, callId) {
      return change(write, 'dispatch', (cp) => {
        cp.openTurn!.actors[i].progress = { state: 'dispatched', callId };
      });
    },
    actorSucceeded(write, i, callId, result, _cost, costComplete) {
      return {
        checkpoint: change(write, 'success', (cp) => {
          cp.openTurn!.actors[i].progress = { state: 'succeeded', callId, result, costComplete };
        }),
        transcript: null,
      };
    },
    actorFailed(write, i, callId, error) {
      return change(write, 'failed', (cp) => {
        cp.openTurn!.actors[i].progress = { state: 'uncertain', callId, error };
      });
    },
    checkpointTurn(write, machine) {
      return change(write, 'checkpoint', (cp) => {
        cp.machine = machine;
        cp.openTurn = null;
      });
    },
    finishChild(write, machine, terminal) {
      return change(write, 'finish', (cp) => {
        cp.machine = machine;
        cp.terminal = terminal;
      });
    },
    readTranscript() {
      return [];
    },
    readCostEvents() {
      return [];
    },
  };
  return { store, view, operations };
}

describe('strict worker local lifecycle', () => {
  it('terminalizes every unfinished child after a graceful stop and drains last', async () => {
    const rootId = 'stop-multiple-children';
    const { store, view, operations } = fixture(rootId);
    view.snapshot.children.push({ ...view.snapshot.children[0], id: 'child-two' });
    view.children.push({ ...structuredClone(view.children[0]), childId: 'child-two' });
    const controller = new AbortController();
    const call = vi.fn(async () => {
      controller.abort();
      return { content: 'answer', isAiGenerated: true, costUsd: 0, costComplete: true };
    });
    const signalDrain = vi.fn(() => {
      expect(view.children.map((child) => child.terminal?.status)).toEqual(['stopped', 'stopped']);
      expect(operations).toEqual(['open', 'dispatch', 'success', 'checkpoint', 'finish', 'finish']);
    });
    const result = await runStrictWorker({
      store,
      owner: workerIdentity,
      writes: workerWrites(store),
      lease: { rootId, epoch: 1 },
      signal: controller.signal,
      trusted: {
        validate: () => true,
        bind: () => ({ callOnce: call, drain: async () => {} }),
        handshake: {
          verifyProcessIdentity: () => ({ handshake: true, nonceId: 'nonce', reason: null }),
          completeHandshake: () => ({ handshake: true, nonceId: 'nonce', reason: null }),
          issueNonce: () => 'nonce',
          confirmDispatch: () => ({ success: true, revoked: false }),
          isActive: () => true,
          signalDrain,
        },
      },
    });
    expect(result.status).toBe('stopped');
    expect(call).toHaveBeenCalledOnce();
    expect(signalDrain).toHaveBeenCalledOnce();
  });

  it('runs multiple children and a later unrelated root without process-wide drain', async () => {
    const first = fixture('root-one');
    first.view.snapshot.children.push({ ...first.view.snapshot.children[0], id: 'child-two' });
    first.view.children.push({ ...structuredClone(first.view.children[0]), childId: 'child-two' });
    const second = fixture('root-two');
    const call = vi.fn(async () => ({
      content: 'answer',
      isAiGenerated: true,
      costUsd: 0,
      costComplete: true,
    }));
    const drains: Array<{ rootId: string; terminal: number; calls: number }> = [];
    const trusted: StrictTrustedService = {
      validate: () => true,
      bind: () => ({ callOnce: call, drain: async () => {} }),
      handshake: {
        verifyProcessIdentity: () => ({ handshake: true, nonceId: 'nonce', reason: null }),
        completeHandshake: () => ({ handshake: true, nonceId: 'nonce', reason: null }),
        issueNonce: () => 'nonce',
        confirmDispatch: () => ({ success: true, revoked: false }),
        isActive: () => true,
        signalDrain: (_pid, rootId) => {
          const f = rootId === 'root-one' ? first : second;
          drains.push({
            rootId,
            terminal: f.view.children.filter((c) => c.terminal).length,
            calls: call.mock.calls.length,
          });
        },
      },
    };
    const run = (f: ReturnType<typeof fixture>, rootId: string) =>
      runStrictWorker({
        store: f.store,
        owner: workerIdentity,
        writes: workerWrites(f.store),
        lease: { rootId, epoch: 1 },
        trusted,
      });
    expect((await run(first, 'root-one')).status).toBe('completed');
    expect(first.view.children.map((child) => child.terminal?.status)).toEqual([
      'completed',
      'completed',
    ]);
    expect((await run(second, 'root-two')).status).toBe('completed');
    expect(call).toHaveBeenCalledTimes(6);
    expect(drains).toEqual([
      { rootId: 'root-one', terminal: 2, calls: 4 },
      { rootId: 'root-two', terminal: 1, calls: 6 },
    ]);
  });
  it('excludes a second epoch until the first provider call drains and the worker settles', async () => {
    const { store, operations } = fixture();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const call = vi.fn(async () => {
      entered();
      await held;
      return { content: 'answer', isAiGenerated: true, costUsd: 0, costComplete: true };
    });
    const trusted: StrictTrustedService = {
      validate: () => true,
      bind: () => ({ callOnce: call, drain: async () => {} }),
    };
    const controller = new AbortController();
    const first = runStrictWorker({
      store,
      owner: workerIdentity,
      writes: workerWrites(store),
      lease: { rootId: 'lease-root', epoch: 1 },
      trusted,
      signal: controller.signal,
    });
    try {
      await started;
      controller.abort();
      expect(
        await runStrictWorker({
          store,
          owner: workerIdentity,
          writes: workerWrites(store),
          lease: { rootId: 'lease-root', epoch: 2 },
          trusted,
        }),
      ).toEqual({ status: 'error', reason: 'Worker already active' });
      expect(call).toHaveBeenCalledTimes(1);
      expect(operations).toEqual(['open', 'dispatch']);
    } finally {
      release();
    }
    expect((await first).status).toBe('stopped');
    expect(operations).toContain('success');
    expect(
      (
        await runStrictWorker({
          store,
          owner: workerIdentity,
          writes: workerWrites(store),
          lease: { rootId: 'lease-root', epoch: 1 },
          trusted,
        })
      ).status,
    ).toBe('stopped');
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('shares the worker guard across duplicate module imports during a call', async () => {
    const rootId = 'duplicate-worker-import';
    const { store, operations } = fixture(rootId);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const call = vi.fn(async () => {
      entered();
      await held;
      return { content: 'answer', isAiGenerated: true, costUsd: 0, costComplete: true };
    });
    const trusted: StrictTrustedService = {
      validate: () => true,
      bind: () => ({ callOnce: call, drain: async () => {} }),
    };
    const options = {
      store,
      owner: workerIdentity,
      writes: workerWrites(store),
      lease: { rootId, epoch: 1 },
      trusted,
    };
    const duplicatePath = '../../src/engine/strict-worker.js?duplicate';
    const duplicate = (await import(
      duplicatePath
    )) as typeof import('../../src/engine/strict-worker.js');
    const first = runStrictWorker(options);
    try {
      await started;
      expect(await duplicate.runStrictWorker(options)).toEqual({
        status: 'error',
        reason: 'Worker already active',
      });
      expect(call).toHaveBeenCalledTimes(1);
      expect(operations).toEqual(['open', 'dispatch']);
    } finally {
      release();
    }
    expect((await first).status).toBe('completed');
  });

  it('retains the shared guard across duplicate imports after an undrained call', async () => {
    const rootId = 'duplicate-undrained-import';
    const { store } = fixture(rootId);
    const call = vi.fn(async () => ({
      content: 'answer',
      isAiGenerated: true,
      costUsd: 0,
      costComplete: true,
    }));
    const options = {
      store,
      owner: workerIdentity,
      writes: workerWrites(store),
      lease: { rootId, epoch: 1 },
      trusted: {
        validate: () => true as const,
        bind: () => ({
          callOnce: call,
          drain: async () => {
            throw new Error('cleanup unknown');
          },
        }),
      },
    };
    const duplicatePath = '../../src/engine/strict-worker.js?duplicate';
    const duplicate = (await import(
      duplicatePath
    )) as typeof import('../../src/engine/strict-worker.js');
    expect((await runStrictWorker(options)).status).toBe('undrained');
    expect(await duplicate.runStrictWorker(options)).toEqual({
      status: 'error',
      reason: 'Worker already active',
    });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid leases before touching storage or transport', async () => {
    const { store } = fixture();
    const read = vi.spyOn(store, 'load');
    const bind = vi.fn();
    const trusted: StrictTrustedService = { validate: () => true, bind };
    expect(
      (
        await runStrictWorker({
          store,
          owner: workerIdentity,
          writes: workerWrites(store),
          lease: { rootId: 'lease-root', epoch: 0 },
          trusted,
        })
      ).status,
    ).toBe('error');
    expect(read).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
  });

  it('rejects an identity for another process and a refused lease before loading or binding', async () => {
    const { store } = fixture();
    const read = vi.spyOn(store, 'load');
    const bind = vi.fn();
    const trusted: StrictTrustedService = { validate: () => true, bind };
    const writes = workerWrites(store);
    const lease = { rootId: 'lease-root', epoch: 1 };
    expect(
      (
        await runStrictWorker({
          store,
          writes,
          owner: { ...workerIdentity, pid: process.pid + 1 },
          lease,
          trusted,
        })
      ).status,
    ).toBe('error');
    writes.verifyLease = () => {
      throw new Error('stale');
    };
    expect(
      (await runStrictWorker({ store, writes, owner: workerIdentity, lease, trusted })).status,
    ).toBe('uncertain');
    expect(read).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
  });

  it('does not send on a replayed dispatch receipt', async () => {
    const { store, operations } = fixture();
    const writes = workerWrites(store);
    writes.dispatchActor = () => ({ kind: 'replayed' });
    const call = vi.fn();
    const result = await runStrictWorker({
      store,
      writes,
      owner: workerIdentity,
      lease: { rootId: 'lease-root', epoch: 1 },
      trusted: { validate: () => true, bind: () => ({ callOnce: call, drain: async () => {} }) },
    });
    expect(result.status).toBe('uncertain');
    expect(call).not.toHaveBeenCalled();
    expect(operations).toEqual(['open']);
  });

  it('does not settle a response until transport cleanup resolves', async () => {
    const { store, operations } = fixture();
    let finishDrain!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      finishDrain = resolve;
    });
    const controller = new AbortController();
    const pending = runStrictWorker({
      store,
      writes: workerWrites(store),
      owner: workerIdentity,
      lease: { rootId: 'lease-root', epoch: 1 },
      signal: controller.signal,
      trusted: {
        validate: () => true,
        bind: () => ({
          callOnce: async () => ({
            content: 'answer',
            isAiGenerated: true,
            costUsd: 0,
            costComplete: true,
          }),
          drain: async () => {
            entered();
            await held;
          },
        }),
      },
    });
    await started;
    controller.abort();
    expect(operations).toEqual(['open', 'dispatch']);
    finishDrain();
    expect((await pending).status).toBe('stopped');
    expect(operations).toEqual(['open', 'dispatch', 'success', 'checkpoint', 'finish']);
  });

  it('stops after a stale settlement fence instead of dispatching again', async () => {
    const { store, operations } = fixture();
    const writes = workerWrites(store);
    let revoked = false;
    const originalSuccess = writes.actorSucceeded;
    writes.actorSucceeded = (owner, write, ...args) => {
      expect(owner).toEqual(workerIdentity);
      expect(write.lease).toEqual({ rootId: 'lease-root', epoch: 1 });
      if (revoked) throw new Error('lease revoked');
      return originalSuccess(owner, write, ...args);
    };
    const call = vi.fn(async () => {
      revoked = true;
      return { content: 'answer', isAiGenerated: true, costUsd: 0, costComplete: true };
    });
    const result = await runStrictWorker({
      store,
      writes,
      owner: workerIdentity,
      lease: { rootId: 'lease-root', epoch: 1 },
      trusted: { validate: () => true, bind: () => ({ callOnce: call, drain: async () => {} }) },
    });
    expect(result.status).toBe('uncertain');
    expect(operations).toEqual(['open', 'dispatch']);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'failure'])(
    'keeps an undrained %s attempt blocked without settlement',
    async (outcome) => {
      const rootId = `undrained-${outcome}`;
      const { store, operations } = fixture(rootId);
      const writes = workerWrites(store);
      const lease = { rootId, epoch: 1 };
      const call = vi.fn(async () => {
        if (outcome === 'failure') throw new Error('request failed');
        return { content: 'answer', isAiGenerated: true, costUsd: 0, costComplete: true };
      });
      const trusted: StrictTrustedService = {
        validate: () => true,
        bind: () => ({
          callOnce: call,
          drain: async () => {
            throw new Error('cleanup unknown');
          },
        }),
      };
      expect(
        (await runStrictWorker({ store, writes, owner: workerIdentity, lease, trusted })).status,
      ).toBe('undrained');
      expect(operations).toEqual(['open', 'dispatch']);
      expect(
        await runStrictWorker({ store, writes, owner: workerIdentity, lease, trusted }),
      ).toEqual({ status: 'error', reason: 'Worker already active' });
      expect(call).toHaveBeenCalledTimes(1);
    },
  );
});
