import type Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StrictV2Decision } from '../../src/db/strict-v2-decisions.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { bridgeExperimentalPricedStrictV2PrespawnConfigured } from '../../src/services/strict-v2-prespawn-priced-bridge.js';
import { StrictV2PrespawnNotStarted } from '../../src/services/strict-v2-prespawn-not-started.js';
import { StrictV2ParentClaimBusy } from '../../src/db/strict-v2-parent-claim.js';

const mocked = vi.hoisted(() => ({
  reconcile: vi.fn(),
  admit: vi.fn(),
  start: vi.fn(),
  abandon: vi.fn(),
  claim: vi.fn(),
  assertHeld: vi.fn(),
  release: vi.fn(),
}));

vi.mock('../../src/db/strict-v2-accepted-receipt.js', () => ({
  reconcileStrictV2AtomicDecision: mocked.reconcile,
}));
vi.mock('../../src/db/strict-v2-parent-claim.js', () => ({
  claimStrictV2Parent: mocked.claim,
  StrictV2ParentClaimBusy: class StrictV2ParentClaimBusy extends Error {},
}));
vi.mock('../../src/db/strict-v2-prespawn-admission.js', () => ({
  admitExperimentalPricedStrictV2Prespawn: mocked.admit,
}));
vi.mock('../../src/db/strict-v2-prespawn-abandon.js', () => ({
  abandonStrictV2Prespawn: mocked.abandon,
}));
vi.mock('../../src/services/strict-v2-prespawn-priced-supervisor.js', () => ({
  superviseExperimentalPricedStrictV2PrespawnConfigured: mocked.start,
}));

const approval = {
  version: 2,
  rootId: 'root',
  requestId: 'request',
  previewToken: 'preview',
  approvedCapUsd: 2,
  confirmCost: true,
  acknowledgeUncertainCharges: true,
} as const;
const receipt: StrictV2Decision = {
  approval,
  decision: 'accepted',
  code: 'accepted',
  generation: 2,
  decidedAt: '2026-11-15T00:00:00Z',
};
const db = {} as Database.Database;
const bound = { tokensPerByte: 1, framingTokens: 100 };
const claim = {
  databaseIdentity: 'database',
  assertHeld: mocked.assertHeld,
  release: mocked.release,
};

function bridge(registry: LaunchRegistry) {
  return bridgeExperimentalPricedStrictV2PrespawnConfigured(db, registry, approval, 'scope', bound);
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocked.reconcile.mockReturnValue({ status: 'pending_or_unknown', admissionAllowed: false });
  mocked.claim.mockReturnValue(claim);
  mocked.admit.mockReturnValue({ replayed: false, receipt, capability: 'secret' });
});

describe('experimental priced pre-spawn bridge', () => {
  it('passes the claim into admission and holds it until authenticated readiness', async () => {
    const registry = new LaunchRegistry();
    const ready = deferred();
    const done = deferred();
    mocked.admit.mockImplementation((_db, _terms, input) => {
      expect(registry.has('root')).toBe(true);
      expect(input.parentClaim).toBe(claim);
      return { replayed: false, receipt, capability: 'secret' };
    });
    mocked.start.mockReturnValue({ ready: ready.promise, done: done.promise, stop: vi.fn() });
    expect(bridge(registry)).toEqual({ replayed: false, receipt });
    expect(mocked.reconcile.mock.calls[0][2]).toMatchObject({
      compatibility: { credentialScope: 'scope' },
      pricing: expect.objectContaining({ validateEvidence: expect.any(Function) }),
    });
    expect(mocked.start).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(mocked.start).toHaveBeenCalledWith(
      db,
      { rootId: 'root', generation: 2 },
      'secret',
      'scope',
      bound,
    );
    expect(mocked.release).not.toHaveBeenCalled();
    ready.resolve();
    await ready.promise;
    await Promise.resolve();
    expect(mocked.release).toHaveBeenCalledOnce();
    expect(registry.has('root')).toBe(true);
    done.resolve();
    await done.promise;
    await Promise.resolve();
    expect(mocked.release).toHaveBeenCalledOnce();
    expect(registry.has('root')).toBe(false);
  });

  it('retains the claim after failed readiness until observed completion', async () => {
    const registry = new LaunchRegistry();
    const ready = deferred();
    const done = deferred();
    mocked.start.mockReturnValue({ ready: ready.promise, done: done.promise, stop: vi.fn() });
    bridge(registry);
    await Promise.resolve();
    ready.reject(new Error('readiness failed'));
    await ready.promise.catch(() => undefined);
    expect(mocked.release).not.toHaveBeenCalled();
    expect(registry.has('root')).toBe(true);
    done.resolve();
    await done.promise;
    await Promise.resolve();
    expect(mocked.release).toHaveBeenCalledOnce();
    expect(registry.has('root')).toBe(false);
  });

  it('replays, refuses, and fails without starting a child', () => {
    const registry = new LaunchRegistry();
    mocked.reconcile.mockReturnValueOnce({ status: 'recorded', receipt });
    expect(bridge(registry)).toEqual({ replayed: true, receipt });
    expect(mocked.claim).not.toHaveBeenCalled();
    mocked.admit.mockReturnValueOnce({ replayed: true, receipt });
    expect(bridge(registry).replayed).toBe(true);
    const refusal = { ...receipt, decision: 'rejected', code: 'stale_preview', generation: null };
    mocked.admit.mockReturnValueOnce({ replayed: false, receipt: refusal });
    expect(bridge(registry).receipt).toEqual(refusal);
    mocked.admit.mockImplementationOnce(() => {
      throw new Error('admission failed');
    });
    expect(() => bridge(registry)).toThrow('admission failed');
    expect(mocked.release).toHaveBeenCalledTimes(3);
    expect(registry.has('root')).toBe(false);
    expect(mocked.start).not.toHaveBeenCalled();
  });

  it('fails closed on conflicts, unverified decisions, and occupied registry', () => {
    const registry = new LaunchRegistry();
    mocked.reconcile.mockReturnValueOnce({ status: 'conflict' });
    expect(() => bridge(registry)).toThrow(/conflict/);
    mocked.reconcile.mockReturnValueOnce({ status: 'unverified' });
    expect(() => bridge(registry)).toThrow(/provenance/);
    registry.register('root', { stopGracefully: vi.fn(), done: Promise.resolve() });
    expect(() => bridge(registry)).toThrow(/already active/);
    expect(mocked.admit).not.toHaveBeenCalled();
  });

  it('rechecks a busy parent claim for a raced decision', () => {
    const registry = new LaunchRegistry();
    mocked.claim.mockImplementationOnce(() => {
      throw new StrictV2ParentClaimBusy();
    });
    mocked.reconcile.mockReturnValueOnce({ status: 'pending_or_unknown' });
    mocked.reconcile.mockReturnValueOnce({ status: 'recorded', receipt });
    expect(bridge(registry)).toEqual({ replayed: true, receipt });
    expect(registry.has('root')).toBe(false);
    mocked.claim.mockImplementationOnce(() => {
      throw new StrictV2ParentClaimBusy();
    });
    expect(() => bridge(registry)).toThrow(/in progress/);
    expect(registry.has('root')).toBe(false);
    expect(mocked.admit).not.toHaveBeenCalled();
  });

  it('forwards stop to a started child and keeps the claim until completion', async () => {
    const registry = new LaunchRegistry();
    const ready = deferred();
    const done = deferred();
    const stop = vi.fn();
    mocked.start.mockReturnValue({ ready: ready.promise, done: done.promise, stop });
    bridge(registry);
    await Promise.resolve();
    registry.stop('root');
    expect(stop).toHaveBeenCalledOnce();
    expect(mocked.release).not.toHaveBeenCalled();
    done.reject(new Error('startup failed'));
    await done.promise.catch(() => undefined);
    await Promise.resolve();
    expect(mocked.release).toHaveBeenCalledOnce();
    expect(registry.has('root')).toBe(false);
  });

  it('abandons a stopped or proven unstarted attempt', async () => {
    const registry = new LaunchRegistry();
    bridge(registry);
    await registry.stopAll();
    expect(mocked.start).not.toHaveBeenCalled();
    expect(mocked.abandon).toHaveBeenCalledWith(db, 'root', 2);
    mocked.abandon.mockClear();
    mocked.start.mockImplementationOnce(() => {
      throw new StrictV2PrespawnNotStarted(new Error('preparation failed'));
    });
    bridge(registry);
    await Promise.resolve();
    expect(mocked.abandon).toHaveBeenCalledOnce();
    expect(mocked.release).toHaveBeenCalledTimes(2);
    expect(registry.has('root')).toBe(false);
  });

  it('retains ownership after an unknown startup failure', async () => {
    const registry = new LaunchRegistry();
    mocked.start.mockImplementationOnce(() => {
      throw new Error('unknown startup failure');
    });
    bridge(registry);
    await Promise.resolve();
    expect(mocked.abandon).not.toHaveBeenCalled();
    expect(mocked.release).not.toHaveBeenCalled();
    expect(registry.has('root')).toBe(true);
  });

  it('retains ownership when abandonment fails', async () => {
    const registry = new LaunchRegistry();
    mocked.abandon.mockImplementationOnce(() => {
      throw new Error('database unavailable');
    });
    bridge(registry);
    registry.stop('root');
    await Promise.resolve();
    expect(mocked.start).not.toHaveBeenCalled();
    expect(mocked.abandon).toHaveBeenCalledOnce();
    expect(mocked.release).not.toHaveBeenCalled();
    expect(registry.has('root')).toBe(true);
  });
});
