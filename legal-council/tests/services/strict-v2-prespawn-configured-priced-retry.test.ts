import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
  handshakeId: 'handshake',
};
const clean = () => ({
  ready: Promise.resolve(evidence),
  exited: Promise.resolve({ code: 0, signal: null }),
});
const busy = () => new Database.SqliteError('database is locked', 'SQLITE_BUSY');

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(verifyStrictV2PrespawnObservedBinding).mockReturnValue('nonce');
  vi.mocked(settleExperimentalStrictV2PricedOutcome).mockReturnValue({
    status: 'completed',
    spendUsd: 1,
  });
});

describe('priced settlement binding retry', () => {
  it('retries a transient read lock while consuming clean-exit authority only once', async () => {
    vi.mocked(verifyStrictV2PrespawnObservedBinding)
      .mockImplementationOnce(() => {
        throw busy();
      })
      .mockReturnValue('nonce');
    const eligibility = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const stop = vi.fn();
    const result = await finishExperimentalPricedStrictV2PrespawnConfigured(
      db,
      clean(),
      stop,
      eligibility,
      'account:1',
    );
    expect(result).toEqual({ status: 'settled', workerStatus: 'completed', spendUsd: 1 });
    expect(eligibility).toHaveBeenCalledOnce();
    expect(verifyStrictV2PrespawnObservedBinding).toHaveBeenCalledTimes(2);
    expect(settleExperimentalStrictV2PricedOutcome).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
  });

  it('bounds persistent contention and retains the reservation', async () => {
    vi.mocked(verifyStrictV2PrespawnObservedBinding).mockImplementation(() => {
      throw busy();
    });
    const stop = vi.fn();
    const result = await finishExperimentalPricedStrictV2PrespawnConfigured(
      db,
      clean(),
      stop,
      () => true,
      'account:1',
    );
    expect(result).toEqual({ status: 'reservation_retained' });
    expect(verifyStrictV2PrespawnObservedBinding).toHaveBeenCalledTimes(3);
    expect(settleExperimentalStrictV2PricedOutcome).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('does not retry invalid evidence or an uncertain settlement outcome', async () => {
    vi.mocked(verifyStrictV2PrespawnObservedBinding).mockImplementationOnce(() => {
      throw new Error('Strict v2 persisted binding unavailable');
    });
    expect(
      await finishExperimentalPricedStrictV2PrespawnConfigured(
        db,
        clean(),
        vi.fn(),
        () => true,
        'account:1',
      ),
    ).toEqual({ status: 'reservation_retained' });
    expect(verifyStrictV2PrespawnObservedBinding).toHaveBeenCalledOnce();
    expect(settleExperimentalStrictV2PricedOutcome).not.toHaveBeenCalled();

    vi.mocked(verifyStrictV2PrespawnObservedBinding).mockReturnValue('nonce');
    vi.mocked(settleExperimentalStrictV2PricedOutcome).mockImplementation(() => {
      throw busy();
    });
    expect(
      await finishExperimentalPricedStrictV2PrespawnConfigured(
        db,
        clean(),
        vi.fn(),
        () => true,
        'account:1',
      ),
    ).toEqual({ status: 'reservation_retained' });
    expect(settleExperimentalStrictV2PricedOutcome).toHaveBeenCalledOnce();
  });

  it('never checks binding without observed clean-exit eligibility', async () => {
    const eligibility = vi.fn(() => false);
    expect(
      await finishExperimentalPricedStrictV2PrespawnConfigured(
        db,
        clean(),
        vi.fn(),
        eligibility,
        'account:1',
      ),
    ).toEqual({ status: 'reservation_retained' });
    expect(eligibility).toHaveBeenCalledOnce();
    expect(verifyStrictV2PrespawnObservedBinding).not.toHaveBeenCalled();
    expect(settleExperimentalStrictV2PricedOutcome).not.toHaveBeenCalled();
  });
});
