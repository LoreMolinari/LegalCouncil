import { describe, expect, it, vi } from 'vitest';
import { finishStrictV2PrespawnConfigured } from '../../src/services/strict-v2-prespawn-configured-settlement.js';

const evidence = {
  rootId: 'root',
  generation: 2,
  pid: 123,
  processIdentity: 'process',
  handshakeId: 'handshake',
};

describe('pre-spawn configured settlement gate', () => {
  it.each([
    ['missing exit', null],
    ['nonzero exit', { code: 1, signal: null }],
    ['signalled exit', { code: null, signal: 'SIGKILL' }],
    ['missing signal', { code: 0 }],
    ['missing code', { signal: null }],
  ])('retains the reservation for %s even if eligibility says yes', async (_name, exit) => {
    const eligible = vi.fn(() => true);
    const settle = vi.fn(() => ({ status: 'reservation_retained' as const }));
    const result = await finishStrictV2PrespawnConfigured(
      { ready: Promise.resolve(evidence), exited: Promise.resolve(exit) },
      vi.fn(),
      eligible,
      settle,
    );
    expect(result).toEqual({ status: 'reservation_retained' });
    expect(eligible).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it('requires eligibility after a clean exit before calling settlement', async () => {
    const eligible = vi.fn(() => false);
    const settle = vi.fn(() => ({ status: 'reservation_retained' as const }));
    const result = await finishStrictV2PrespawnConfigured(
      { ready: Promise.resolve(evidence), exited: Promise.resolve({ code: 0, signal: null }) },
      vi.fn(),
      eligible,
      settle,
    );
    expect(result).toEqual({ status: 'reservation_retained' });
    expect(eligible).toHaveBeenCalledOnce();
    expect(settle).not.toHaveBeenCalled();
  });

  it('settles only after readiness, clean exit, and eligibility', async () => {
    const outcome = { status: 'settled' as const, workerStatus: 'completed' as const, spendUsd: 1 };
    const settle = vi.fn(() => outcome);
    const result = await finishStrictV2PrespawnConfigured(
      { ready: Promise.resolve(evidence), exited: Promise.resolve({ code: 0, signal: null }) },
      vi.fn(),
      () => true,
      settle,
    );
    expect(result).toEqual(outcome);
    expect(settle).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledWith(evidence);
  });

  it('retains the reservation when settlement throws', async () => {
    const stop = vi.fn();
    const result = await finishStrictV2PrespawnConfigured(
      { ready: Promise.resolve(evidence), exited: Promise.resolve({ code: 0, signal: null }) },
      stop,
      () => true,
      () => {
        throw new Error('settlement unavailable');
      },
    );
    expect(result).toEqual({ status: 'reservation_retained' });
    expect(stop).toHaveBeenCalledOnce();
  });
});
