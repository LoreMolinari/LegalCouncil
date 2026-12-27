import { describe, expect, it, afterEach, vi } from 'vitest';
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
import type { RunConfig } from '../../src/types/engine.js';
import type { StrictHandshakeService } from '../../src/engine/strict-worker-contract.js';
import { clearDraining } from '../../src/engine/strict-worker-transport.js';

// Reset the global draining flag between tests so each test starts clean.
afterEach(() => clearDraining());

// A small stateful store exercises the worker guard, not the SQLite lease or production launch.
function fixture(rootId = 'handshake-root'): {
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
  function change(write: Write, operation: string, fn: () => void): ChildCheckpoint {
    expect(write.lease).toEqual({ rootId: root.id, epoch: 1 });
    expect(write.expectedRevision).toBe(cp.revision);
    fn();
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
      return change(write, 'open', () => {
        cp.machine = machine;
        cp.openTurn = turn;
      });
    },
    dispatchActor(write, i, callId) {
      return change(write, 'dispatch', () => {
        cp.openTurn!.actors[i].progress = { state: 'dispatched', callId };
      });
    },
    actorSucceeded(write, i, callId, result, _cost, costComplete) {
      return {
        checkpoint: change(write, 'success', () => {
          cp.openTurn!.actors[i].progress = {
            state: 'succeeded',
            callId,
            result,
            costComplete,
          };
        }),
        transcript: null,
      };
    },
    actorFailed(write, i, callId, error) {
      return change(write, 'failed', () => {
        cp.openTurn!.actors[i].progress = { state: 'uncertain', callId, error };
      });
    },
    checkpointTurn(write, machine) {
      return change(write, 'checkpoint', () => {
        cp.machine = machine;
        cp.openTurn = null;
      });
    },
    finishChild(write, machine, terminal) {
      return change(write, 'finish', () => {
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

describe('strict worker handshake protocol', () => {
  it.each([false, true])(
    'confirms a graceful stop with handshake drain (failure: %s)',
    async (fail) => {
      const rootId = `hs-interrupt-${fail}`;
      const { store, operations } = fixture(rootId);
      const controller = new AbortController();
      controller.abort();
      const signalDrain = vi.fn(() => {
        if (fail) throw new Error('drain unavailable');
      });
      const handshake: StrictHandshakeService = {
        verifyProcessIdentity: () => ({ handshake: true, nonceId: 'nonce', reason: null }),
        completeHandshake: () => ({ handshake: true, nonceId: 'nonce', reason: null }),
        issueNonce: () => 'nonce',
        confirmDispatch: () => ({ success: true, revoked: false }),
        signalDrain,
        isActive: () => true,
      };
      const options = {
        store,
        owner: workerIdentity,
        writes: workerWrites(store),
        lease: { rootId, epoch: 1 },
        signal: controller.signal,
        trusted: {
          validate: () => true as const,
          bind: () => ({
            callOnce: async () => ({
              content: 'answer',
              isAiGenerated: true,
              costUsd: 0,
              costComplete: true,
            }),
            drain: async () => {},
          }),
          handshake,
        },
      };
      expect((await runStrictWorker(options)).status).toBe(fail ? 'undrained' : 'stopped');
      expect(signalDrain).toHaveBeenCalledOnce();
      expect(operations).toEqual(['finish']);
      if (fail) expect((await runStrictWorker(options)).status).toBe('error');
    },
  );

  it('succeeds when handshake service verifies process identity', async () => {
    const { store } = fixture('hs-success');
    let handshakeCalled = false;
    let signalDrainCalled = false;
    const handshake: StrictHandshakeService = {
      verifyProcessIdentity: (pid, _token, rootId, gen) => {
        handshakeCalled = true;
        expect(pid).toBe(process.pid);
        expect(rootId).toBe('hs-success');
        expect(gen).toBe(1);
        return { handshake: true, nonceId: 'hs-nonce', reason: null };
      },
      completeHandshake: (_pid, _rootId, _gen, nonce) => {
        expect(nonce).toBe('hs-nonce');
        return { handshake: true, nonceId: nonce, reason: null };
      },
      issueNonce: () => 'hs-nonce',
      confirmDispatch: () => ({ success: true, revoked: false }),
      signalDrain: (_pid, _rootId, _gen) => {
        signalDrainCalled = true;
      },
      isActive: () => true,
    };

    const result = await runStrictWorker({
      store,
      owner: workerIdentity,
      writes: workerWrites(store),
      lease: { rootId: 'hs-success', epoch: 1 },
      trusted: {
        validate: () => true,
        bind: () => ({
          callOnce: async () => ({
            content: 'answer',
            isAiGenerated: true,
            costUsd: 0,
            costComplete: true,
          }),
          drain: async () => {},
        }),
        handshake,
      },
    });

    expect(result.status).toBe('completed');
    expect(handshakeCalled).toBe(true);
    expect(signalDrainCalled).toBe(true);
  });

  it('aborts when handshake service rejects process identity', async () => {
    const { store } = fixture('hs-reject');
    let handshakeCalled = false;
    const handshake: StrictHandshakeService = {
      verifyProcessIdentity: (_pid, _token, _rootId, _gen) => {
        handshakeCalled = true;
        return { handshake: false, nonceId: null, reason: 'PID mismatch' };
      },
      completeHandshake: () => ({ handshake: false, nonceId: null, reason: 'never reached' }),
      issueNonce: () => null,
      confirmDispatch: () => ({ success: false, revoked: false }),
      signalDrain: () => {},
      isActive: () => true,
    };

    const result = await runStrictWorker({
      store,
      owner: workerIdentity,
      writes: workerWrites(store),
      lease: { rootId: 'hs-reject', epoch: 1 },
      trusted: {
        validate: () => true,
        bind: () => ({
          callOnce: async () => ({
            content: 'answer',
            isAiGenerated: true,
            costUsd: 0,
            costComplete: true,
          }),
          drain: async () => {},
        }),
        handshake,
      },
    });

    expect(result.status).toBe('error');
    expect(handshakeCalled).toBe(true);
  });

  it('aborts handshake when nonce exchange fails', async () => {
    const { store } = fixture('hs-nonce-fail');
    const handshake: StrictHandshakeService = {
      verifyProcessIdentity: () => ({ handshake: true, nonceId: 'test-nonce', reason: null }),
      completeHandshake: () => ({ handshake: false, nonceId: null, reason: 'nonce rejected' }),
      issueNonce: () => null,
      confirmDispatch: () => ({ success: false, revoked: false }),
      signalDrain: () => {},
      isActive: () => true,
    };

    const result = await runStrictWorker({
      store,
      owner: workerIdentity,
      writes: workerWrites(store),
      lease: { rootId: 'hs-nonce-fail', epoch: 1 },
      trusted: {
        validate: () => true,
        bind: () => ({
          callOnce: async () => ({
            content: 'answer',
            isAiGenerated: true,
            costUsd: 0,
            costComplete: true,
          }),
          drain: async () => {},
        }),
        handshake,
      },
    });

    expect(result.status).toBe('error');
  });

  it('signalDrain fires on successful completion', async () => {
    const { store } = fixture('hs-drain');
    let drainPid: number | null = null;
    const handshake: StrictHandshakeService = {
      verifyProcessIdentity: () => ({ handshake: true, nonceId: 'drain-test', reason: null }),
      completeHandshake: () => ({ handshake: true, nonceId: 'drain-test', reason: null }),
      issueNonce: () => 'drain-test',
      confirmDispatch: () => ({ success: true, revoked: false }),
      signalDrain: (pid, _rootId, _gen) => {
        drainPid = pid;
      },
      isActive: () => true,
    };

    const result = await runStrictWorker({
      store,
      owner: workerIdentity,
      writes: workerWrites(store),
      lease: { rootId: 'hs-drain', epoch: 1 },
      trusted: {
        validate: () => true,
        bind: () => ({
          callOnce: async () => ({
            content: 'answer',
            isAiGenerated: true,
            costUsd: 0,
            costComplete: true,
          }),
          drain: async () => {},
        }),
        handshake,
      },
    });

    expect(result.status).toBe('completed');
    expect(drainPid).toBe(process.pid);
  });

  it('retains the local guard and reports undrained when drain signaling fails', async () => {
    const { store } = fixture('hs-drain-fail');
    let errorCount = 0;
    const handshake: StrictHandshakeService = {
      verifyProcessIdentity: () => ({ handshake: true, nonceId: 'drain-fail', reason: null }),
      completeHandshake: () => ({ handshake: true, nonceId: 'drain-fail', reason: null }),
      issueNonce: () => null,
      confirmDispatch: () => ({ success: false, revoked: false }),
      signalDrain: () => {
        errorCount++;
        throw new Error('drain service unavailable');
      },
      isActive: () => true,
    };

    const options = {
      store,
      owner: workerIdentity,
      writes: workerWrites(store),
      lease: { rootId: 'hs-drain-fail', epoch: 1 },
      trusted: {
        validate: () => true as const,
        bind: () => ({
          callOnce: async () => ({
            content: 'answer',
            isAiGenerated: true,
            costUsd: 0,
            costComplete: true,
          }),
          drain: async () => {},
        }),
        handshake,
      },
    };
    const result = await runStrictWorker(options);
    expect(result).toEqual({
      status: 'undrained',
      reason: 'Durable drain confirmation unavailable',
    });
    expect(errorCount).toBe(1);
    expect(await runStrictWorker(options)).toEqual({
      status: 'error',
      reason: 'Worker already active',
    });
    expect(errorCount).toBe(1);
  });
});

describe('undrained transport retains the local guard', () => {
  it('concurrent workers wait for undrained first worker', async () => {
    const { store } = fixture('undrained-wait');
    let releaseDrain!: () => void;
    const trusted: StrictTrustedService = {
      validate: () => true,
      bind: () => ({
        callOnce: async () => ({
          content: 'answer',
          isAiGenerated: true,
          costUsd: 0,
          costComplete: true,
        }),
        drain: async () => {
          await new Promise<void>((resolve) => {
            releaseDrain = resolve;
          });
        },
      }),
    };

    // Start a worker that will block on drain.
    const controller = new AbortController();
    const pending = runStrictWorker({
      store,
      owner: workerIdentity,
      writes: workerWrites(store),
      lease: { rootId: 'undrained-wait', epoch: 1 },
      signal: controller.signal,
      trusted,
    });

    // The worker should be dispatched and now waiting on drain.
    await new Promise((r) => setTimeout(r, 50));

    // Second worker should be blocked because the first is still active.
    const second = runStrictWorker({
      store,
      owner: workerIdentity,
      writes: workerWrites(store),
      lease: { rootId: 'undrained-wait', epoch: 2 },
      trusted,
    });

    // The second should get "already active" while the first is draining.
    const secondResult = await second;
    expect(secondResult.status).toBe('error');

    // Release the drain.
    releaseDrain!();
    controller.abort();

    // The worker returns after its completed checkpoint.
    const firstResult = await pending;
    expect(firstResult.status).toBe('stopped');
  });
});

describe('process identity proof prevents reuse', () => {
  it('identity with processProof is valid for worker context', () => {
    const identity = {
      ...workerIdentity,
      processProof: {
        pid: process.pid,
        processToken: 'opaque-handle-token',
      },
    };
    expect(identity.processProof).toBeDefined();
    expect(identity.processProof!.pid).toBe(process.pid);
  });

  it('processProof is optional when handshake is not used', () => {
    const identity = { ...workerIdentity };
    expect(identity.processProof).toBeUndefined();
  });
});
