import type Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocked = vi.hoisted(() => ({
  acquire: vi.fn(),
  receive: vi.fn(),
  acknowledge: vi.fn(),
  gate: vi.fn(),
  unpricedCheck: vi.fn(),
  settingsCheck: vi.fn(),
  pricedHistory: vi.fn(),
  pricedRead: vi.fn(),
  bindTransport: vi.fn(),
  closeTransport: vi.fn(),
  unpricedLifecycle: vi.fn(),
  pricedLifecycle: vi.fn(),
}));

vi.mock('../../src/services/strict-v2-prespawn-handoff.js', () => ({
  acquireStrictV2PrespawnHandoff: mocked.acquire,
}));
vi.mock('../../src/services/strict-v2-prespawn-ipc.js', () => ({
  receiveStrictV2PrespawnCapability: mocked.receive,
}));
vi.mock('../../src/services/strict-v2-prespawn-acknowledgement.js', () => ({
  acknowledgeStrictV2PrespawnBinding: mocked.acknowledge,
}));
vi.mock('../../src/services/strict-v2-prespawn-start.js', () => ({
  waitStrictV2PrespawnStart: mocked.gate,
}));
vi.mock('../../src/services/strict-v2-configured-resume-admission.js', () => ({
  checkStrictV2ConfiguredResume: mocked.unpricedCheck,
}));
vi.mock('../../src/services/strict-v2-configured-resume-settings.js', () => ({
  checkStrictV2ConfiguredResumeSettings: mocked.settingsCheck,
}));
vi.mock('../../src/services/strict-v2-experimental-pricing.js', () => ({
  adaptExperimentalPersistedGenerationPricing: mocked.pricedHistory,
}));
vi.mock('../../src/services/strict-v2-experimental-worker-pricing.js', () => ({
  createExperimentalGenerationPricedWorkerReadStore: () => ({ load: mocked.pricedRead }),
}));
vi.mock('../../src/services/strict-http-transport.js', () => ({
  bindStrictPreparedHttpTransportForGeneration: mocked.bindTransport,
}));
vi.mock('../../src/services/strict-v2-owned-configured-lifecycle.js', () => ({
  runStrictV2OwnedConfiguredLifecycle: mocked.unpricedLifecycle,
  runExperimentalGenerationPricedOwnedConfiguredLifecycle: mocked.pricedLifecycle,
}));

import {
  runExperimentalGenerationPricedPrespawnConfiguredResumeChild,
  runStrictV2PrespawnConfiguredResumeChild,
} from '../../src/services/strict-v2-configured-prespawn-child.js';

const database = {} as Database.Database;
const binding = { rootId: 'root', generation: 2 };
const bound = { tokensPerByte: 1, framingTokens: 0 };
const evidence = {
  ...binding,
  pid: 123,
  processIdentity: 'process',
  handshakeId: 'handshake',
};
const assertHeld = vi.fn();
const assertValid = vi.fn();
const closeGate = vi.fn();
const bindPrespawn = vi.fn();
const releaseAfterDrain = vi.fn();
let start: Promise<void>;
let allowStart: () => void;

beforeEach(() => {
  vi.resetAllMocks();
  start = new Promise((resolve) => {
    allowStart = resolve;
  });
  bindPrespawn.mockReturnValue({ handshakeNonceId: 'persisted-nonce' });
  mocked.acquire.mockResolvedValue({
    evidence,
    databaseIdentity: 'database',
    assertHeld,
    bindPrespawn,
    releaseAfterDrain,
  });
  mocked.receive.mockResolvedValue('capability');
  mocked.acknowledge.mockResolvedValue(undefined);
  mocked.gate.mockReturnValue({
    ready: start,
    assertValid,
    stopRequested: () => false,
    close: closeGate,
  });
  mocked.pricedHistory.mockReturnValue({
    state: {
      status: 'running',
      attempts: [{ generation: 2, state: 'active' }],
      snapshot: { run: { provider: { provider: 'openai' } } },
    },
    records: [{ generation: 2 }],
  });
  mocked.pricedRead.mockReturnValue({});
  mocked.bindTransport.mockReturnValue({ close: mocked.closeTransport });
  mocked.closeTransport.mockResolvedValue(undefined);
  const lifecycle = async (
    _db: unknown,
    child: { reserve(): void; handoff: { assertHeld(): void } },
    _scope: unknown,
    _bound: unknown,
    _signal: unknown,
    onReserved: () => Promise<void>,
    _stopRequested: unknown,
    assertReservationOwnership: () => void,
  ) => {
    assertReservationOwnership();
    child.reserve();
    await onReserved();
    child.handoff.assertHeld();
    return { status: 'completed' };
  };
  mocked.pricedLifecycle.mockImplementation(lifecycle);
  mocked.unpricedLifecycle.mockImplementation(lifecycle);
});

describe('configured pre-spawn child selection', () => {
  it('binds and validates priced evidence before acknowledging, then waits for start', async () => {
    const result = runExperimentalGenerationPricedPrespawnConfiguredResumeChild(
      database,
      binding,
      'scope',
      bound,
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(mocked.acknowledge).toHaveBeenCalledOnce());
    expect(bindPrespawn).toHaveBeenCalledWith('capability');
    expect(mocked.pricedHistory).toHaveBeenCalledOnce();
    expect(mocked.settingsCheck).toHaveBeenCalledOnce();
    expect(mocked.bindTransport).toHaveBeenCalledOnce();
    expect(mocked.closeTransport).toHaveBeenCalledOnce();
    expect(mocked.unpricedCheck).not.toHaveBeenCalled();
    expect(assertHeld).toHaveBeenCalled();
    expect(assertValid).not.toHaveBeenCalled();
    allowStart();
    await expect(result).resolves.toEqual({ status: 'completed' });
    expect(mocked.settingsCheck).toHaveBeenCalledTimes(2);
    expect(assertValid).toHaveBeenCalled();
    expect(closeGate).toHaveBeenCalledOnce();
  });

  it.each(['priced', 'unpriced'] as const)(
    'does not reserve or acknowledge when %s ownership is lost before reservation',
    async (mode) => {
      assertHeld.mockImplementation(() => {
        throw new Error('Lost ownership');
      });
      const run =
        mode === 'priced'
          ? runExperimentalGenerationPricedPrespawnConfiguredResumeChild
          : runStrictV2PrespawnConfiguredResumeChild;
      await expect(
        run(database, binding, 'scope', bound, new AbortController().signal),
      ).rejects.toThrow('Lost ownership');
      expect(mocked.unpricedCheck).not.toHaveBeenCalled();
      expect(mocked.pricedHistory).not.toHaveBeenCalled();
      expect(mocked.acknowledge).not.toHaveBeenCalled();
      expect(assertValid).not.toHaveBeenCalled();
      expect(closeGate).toHaveBeenCalledOnce();
    },
  );

  it.each(['history', 'evidence', 'settings', 'transport'] as const)(
    'does not acknowledge or execute when %s validation fails',
    async (failure) => {
      if (failure === 'history')
        mocked.pricedHistory.mockImplementation(() => {
          throw new Error('invalid');
        });
      if (failure === 'evidence') mocked.pricedRead.mockReturnValue(null);
      if (failure === 'settings')
        mocked.settingsCheck.mockImplementation(() => {
          throw new Error('invalid');
        });
      if (failure === 'transport')
        mocked.bindTransport.mockImplementation(() => {
          throw new Error('invalid');
        });
      await expect(
        runExperimentalGenerationPricedPrespawnConfiguredResumeChild(
          database,
          binding,
          'scope',
          bound,
          new AbortController().signal,
        ),
      ).rejects.toThrow();
      expect(mocked.acknowledge).not.toHaveBeenCalled();
      expect(assertValid).not.toHaveBeenCalled();
      expect(releaseAfterDrain).not.toHaveBeenCalled();
      expect(closeGate).toHaveBeenCalledOnce();
    },
  );

  it('refuses execution when settings change after acknowledgement', async () => {
    const result = runExperimentalGenerationPricedPrespawnConfiguredResumeChild(
      database,
      binding,
      'scope',
      bound,
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(mocked.acknowledge).toHaveBeenCalledOnce());
    mocked.settingsCheck.mockImplementation(() => {
      throw new Error('changed');
    });
    allowStart();
    await expect(result).rejects.toThrow('changed');
    expect(releaseAfterDrain).not.toHaveBeenCalled();
    expect(closeGate).toHaveBeenCalledOnce();
  });

  it('keeps the existing child on the unpriced path', async () => {
    allowStart();
    await expect(
      runStrictV2PrespawnConfiguredResumeChild(
        database,
        binding,
        'scope',
        bound,
        new AbortController().signal,
      ),
    ).resolves.toEqual({ status: 'completed' });
    expect(mocked.unpricedCheck).toHaveBeenCalledOnce();
    expect(mocked.unpricedLifecycle).toHaveBeenCalledOnce();
    expect(mocked.pricedLifecycle).not.toHaveBeenCalled();
    expect(mocked.pricedHistory).not.toHaveBeenCalled();
  });
});
