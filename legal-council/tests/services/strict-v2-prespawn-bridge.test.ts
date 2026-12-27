import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { StrictV2Decision } from '../../src/db/strict-v2-decisions.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { bridgeStrictV2MockPrespawn } from '../../src/services/strict-v2-prespawn-bridge.js';
import { StrictV2PrespawnNotStarted } from '../../src/services/strict-v2-prespawn-not-started.js';

const mocked = vi.hoisted(() => ({
  reconcile: vi.fn(),
  admit: vi.fn(),
  start: vi.fn(),
  abandon: vi.fn(),
  claim: vi.fn(),
  releaseClaim: vi.fn(),
}));

vi.mock('../../src/db/strict-v2-prespawn-abandon.js', () => ({
  abandonStrictV2Prespawn: mocked.abandon,
}));
vi.mock('../../src/db/strict-v2-parent-claim.js', () => ({
  claimStrictV2Parent: mocked.claim,
  StrictV2ParentClaimBusy: class StrictV2ParentClaimBusy extends Error {},
}));
vi.mock('../../src/db/strict-v2-accepted-receipt.js', () => ({
  reconcileStrictV2AtomicDecision: mocked.reconcile,
}));
vi.mock('../../src/services/strict-v2-mock-prespawn-admission.js', () => ({
  admitStrictV2MockPrespawn: mocked.admit,
}));
vi.mock('../../src/services/strict-v2-prespawn-supervisor.js', () => ({
  superviseStrictV2PrespawnOfflineMock: mocked.start,
  superviseStrictV2PrespawnConfigured: vi.fn(),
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
  decidedAt: '2026-01-01T00:00:00Z',
};
const db = {} as Database.Database;

beforeEach(() => {
  vi.resetAllMocks();
  mocked.reconcile.mockReturnValue({ status: 'pending_or_unknown', admissionAllowed: false });
  mocked.admit.mockReturnValue({ replayed: false, receipt, capability: 'secret-capability' });
  mocked.claim.mockReturnValue({ release: mocked.releaseClaim });
});

describe('pre-spawn admission bridge', () => {
  it('owns the registry before admission and replays without a second start', async () => {
    const registry = new LaunchRegistry();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mocked.admit.mockImplementation(() => {
      expect(registry.has('root')).toBe(true);
      return { replayed: false, receipt, capability: 'secret-capability' };
    });
    mocked.start.mockReturnValue({ ready: Promise.resolve(), done, stop: vi.fn() });
    const first = bridgeStrictV2MockPrespawn(db, registry, approval);
    expect(first).toEqual({ replayed: false, receipt });
    expect(mocked.start).not.toHaveBeenCalled();
    mocked.reconcile.mockReturnValue({ status: 'recorded', receipt, admissionAllowed: false });
    expect(bridgeStrictV2MockPrespawn(db, registry, approval)).toEqual({
      replayed: true,
      receipt,
    });
    await Promise.resolve();
    expect(mocked.start).toHaveBeenCalledOnce();
    expect(mocked.start).toHaveBeenCalledWith(
      db,
      { rootId: 'root', generation: 2 },
      'secret-capability',
    );
    expect(registry.has('root')).toBe(true);
    finish();
    await done;
    await Promise.resolve();
    expect(registry.has('root')).toBe(false);
  });

  it('retains the accepted reservation without starting when stopped before startup', async () => {
    const registry = new LaunchRegistry();
    expect(bridgeStrictV2MockPrespawn(db, registry, approval)).toEqual({
      replayed: false,
      receipt,
    });
    await registry.stopAll();
    expect(mocked.start).not.toHaveBeenCalled();
    expect(mocked.abandon).toHaveBeenCalledWith(db, 'root', 2);
    expect(registry.has('root')).toBe(false);
  });

  it('releases ownership for transactional replay, refusal, and admission failure', () => {
    const registry = new LaunchRegistry();
    mocked.admit.mockReturnValueOnce({ replayed: true, receipt });
    expect(bridgeStrictV2MockPrespawn(db, registry, approval).replayed).toBe(true);
    expect(registry.has('root')).toBe(false);
    const refusal = { ...receipt, decision: 'rejected', code: 'stale_preview', generation: null };
    mocked.admit.mockReturnValueOnce({ replayed: false, receipt: refusal });
    expect(bridgeStrictV2MockPrespawn(db, registry, approval).receipt).toEqual(refusal);
    expect(registry.has('root')).toBe(false);
    mocked.admit.mockImplementationOnce(() => {
      throw new Error('admission failed');
    });
    expect(() => bridgeStrictV2MockPrespawn(db, registry, approval)).toThrow('admission failed');
    expect(registry.has('root')).toBe(false);
    expect(mocked.start).not.toHaveBeenCalled();
  });

  it('fails closed for unverified decisions, conflicts, and a busy registry', () => {
    const registry = new LaunchRegistry();
    mocked.reconcile.mockReturnValueOnce({ status: 'unverified' });
    expect(() => bridgeStrictV2MockPrespawn(db, registry, approval)).toThrow(/provenance/);
    mocked.reconcile.mockReturnValueOnce({ status: 'conflict' });
    expect(() => bridgeStrictV2MockPrespawn(db, registry, approval)).toThrow(/conflict/);
    registry.register('root', { stopGracefully: vi.fn(), done: Promise.resolve() });
    expect(() => bridgeStrictV2MockPrespawn(db, registry, approval)).toThrow(/already active/);
    expect(mocked.admit).not.toHaveBeenCalled();
  });

  it('keeps acceptance durable if startup fails and never exposes the capability', async () => {
    const registry = new LaunchRegistry();
    mocked.start.mockImplementation(() => {
      throw new Error('startup failure');
    });
    expect(bridgeStrictV2MockPrespawn(db, registry, approval)).toEqual({
      replayed: false,
      receipt,
    });
    await Promise.resolve();
    expect(registry.has('root')).toBe(true);
    expect(mocked.start).toHaveBeenCalledOnce();
    expect(mocked.abandon).not.toHaveBeenCalled();
    expect(mocked.releaseClaim).not.toHaveBeenCalled();
  });

  it('abandons only a proven pre-spawn failure while retaining the receipt', async () => {
    const registry = new LaunchRegistry();
    mocked.start.mockImplementation(() => {
      throw new StrictV2PrespawnNotStarted(new Error('preparation failed'));
    });
    expect(bridgeStrictV2MockPrespawn(db, registry, approval)).toEqual({
      replayed: false,
      receipt,
    });
    await Promise.resolve();
    expect(mocked.abandon).toHaveBeenCalledOnce();
    expect(mocked.abandon).toHaveBeenCalledWith(db, 'root', 2);
    expect(registry.has('root')).toBe(false);
  });

  it('retains ownership when abandonment fails', async () => {
    const registry = new LaunchRegistry();
    mocked.abandon.mockImplementation(() => {
      throw new Error('database unavailable');
    });
    bridgeStrictV2MockPrespawn(db, registry, approval);
    registry.stop('root');
    await Promise.resolve();
    expect(mocked.start).not.toHaveBeenCalled();
    expect(mocked.abandon).toHaveBeenCalledOnce();
    expect(mocked.releaseClaim).not.toHaveBeenCalled();
    expect(registry.has('root')).toBe(true);
  });
});
