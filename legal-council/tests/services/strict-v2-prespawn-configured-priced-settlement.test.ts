import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { verifyStrictV2PrespawnObservedBinding } from '../../src/db/strict-v2-prespawn-observed-binding.js';
import { settleExperimentalStrictV2PricedOutcome } from '../../src/db/strict-v2-priced-root-settlement.js';
import { finishExperimentalPricedStrictV2PrespawnConfigured } from '../../src/services/strict-v2-prespawn-configured-priced-settlement.js';

vi.mock('../../src/db/strict-v2-prespawn-observed-binding.js', () => ({
  verifyStrictV2PrespawnObservedBinding: vi.fn(),
}));
vi.mock('../../src/db/strict-v2-priced-root-settlement.js', () => ({
  settleExperimentalStrictV2PricedOutcome: vi.fn(),
}));

const db = {} as Database.Database;
const evidence = {
  rootId: 'root',
  generation: 2,
  pid: 123,
  processIdentity: 'process',
  handshakeId: 'observed-handshake',
};
const clean = () => ({
  ready: Promise.resolve(evidence),
  exited: Promise.resolve({ code: 0, signal: null }),
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(verifyStrictV2PrespawnObservedBinding).mockReturnValue('durable-nonce');
});

describe('experimental priced configured pre-spawn settlement', () => {
  it('uses the observed worker and persisted nonce with trusted pricing callbacks', async () => {
    vi.mocked(settleExperimentalStrictV2PricedOutcome).mockReturnValue({
      status: 'completed',
      spendUsd: 1.25,
    });
    const result = await finishExperimentalPricedStrictV2PrespawnConfigured(
      db,
      clean(),
      vi.fn(),
      () => true,
      'account:1',
    );
    expect(result).toEqual({ status: 'settled', workerStatus: 'completed', spendUsd: 1.25 });
    expect(verifyStrictV2PrespawnObservedBinding).toHaveBeenCalledWith(db, evidence);
    expect(settleExperimentalStrictV2PricedOutcome).toHaveBeenCalledWith(
      db,
      {
        rootId: 'root',
        generation: 2,
        workerPid: 123,
        processIdentity: 'process',
        handshakeNonceId: 'durable-nonce',
      },
      {
        engineRevision: 'strict-worker-v1',
        pricingVersion: 'token-v1',
        credentialScope: 'account:1',
      },
      expect.objectContaining({
        validateEvidence: expect.any(Function),
        verify: expect.any(Function),
      }),
      expect.any(Function),
    );
  });

  it('reports an interruption selected by the transactional settlement', async () => {
    vi.mocked(settleExperimentalStrictV2PricedOutcome).mockReturnValue({
      status: 'errored',
      spendUsd: 1.25,
    });
    expect(
      await finishExperimentalPricedStrictV2PrespawnConfigured(
        db,
        clean(),
        vi.fn(),
        () => true,
        'account:1',
      ),
    ).toEqual({ status: 'settled', workerStatus: 'errored', spendUsd: 1.25 });
  });

  it.each([
    ['unclean exit', { code: 1, signal: null }, true],
    ['missing exit', null, true],
    ['ineligible exit', { code: 0, signal: null }, false],
  ])('retains the reservation for %s', async (_reason, exit, eligible) => {
    const result = await finishExperimentalPricedStrictV2PrespawnConfigured(
      db,
      { ready: Promise.resolve(evidence), exited: Promise.resolve(exit) },
      vi.fn(),
      () => eligible,
      'account:1',
    );
    expect(result).toEqual({ status: 'reservation_retained' });
    expect(verifyStrictV2PrespawnObservedBinding).not.toHaveBeenCalled();
    expect(settleExperimentalStrictV2PricedOutcome).not.toHaveBeenCalled();
  });

  it.each(['binding', 'settlement', 'credential'])(
    'retains the reservation when %s verification fails',
    async (failure) => {
      if (failure === 'binding')
        vi.mocked(verifyStrictV2PrespawnObservedBinding).mockImplementation(() => {
          throw new Error('binding unavailable');
        });
      if (failure === 'settlement')
        vi.mocked(settleExperimentalStrictV2PricedOutcome).mockImplementation(() => {
          throw new Error('replay unavailable');
        });
      const stop = vi.fn();
      const result = await finishExperimentalPricedStrictV2PrespawnConfigured(
        db,
        clean(),
        stop,
        () => true,
        failure === 'credential' ? '' : 'account:1',
      );
      expect(result).toEqual({ status: 'reservation_retained' });
      expect(stop).toHaveBeenCalledOnce();
    },
  );
});
