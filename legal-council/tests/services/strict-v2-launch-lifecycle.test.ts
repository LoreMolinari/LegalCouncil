import { describe, expect, it, vi } from 'vitest';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import {
  completeStrictV2Lifecycle,
  trackStrictV2Lifecycle,
  type StrictV2WorkerLifecycleResult,
} from '../../src/services/strict-v2-launch-lifecycle.js';

describe('strict v2 diagnostic lifecycle', () => {
  it.each(['completed', 'stopped', 'stopped_at_cap'] as const)(
    'settles only after the worker returns %s',
    async (status) => {
      const order: string[] = [];
      const outcome = await completeStrictV2Lifecycle(
        async () => {
          order.push('worker');
          return { status };
        },
        async (actual) => {
          order.push(`settle:${actual}`);
          return true;
        },
      );
      expect(order).toEqual(['worker', `settle:${status}`]);
      expect(outcome).toEqual({ status: 'settled', workerStatus: status });
    },
  );

  it.each([
    [{ status: 'error', reason: 'failure' }, 'worker_failed'],
    [{ status: 'interrupted', reason: 'checkpoint' }, 'interrupted'],
    [{ status: 'uncertain', reason: 'failure' }, 'worker_uncertain'],
    [{ status: 'undrained', reason: 'failure' }, 'undrained'],
  ] as const)('retains the reservation on %s', async (workerResult, reason) => {
    const settle = vi.fn(async () => true);
    expect(await completeStrictV2Lifecycle(async () => workerResult, settle)).toEqual({
      status: 'reservation_retained',
      reason,
    });
    expect(settle).not.toHaveBeenCalled();
  });

  it('retains reservation on worker rejection, unknown status, or failed settlement', async () => {
    const settle = vi.fn(async () => true);
    expect(
      await completeStrictV2Lifecycle(async () => {
        throw new Error('unknown');
      }, settle),
    ).toEqual({ status: 'reservation_retained', reason: 'worker_uncertain' });
    expect(
      await completeStrictV2Lifecycle(
        async () => ({ status: 'unknown' }) as unknown as StrictV2WorkerLifecycleResult,
        settle,
      ),
    ).toEqual({ status: 'reservation_retained', reason: 'worker_uncertain' });
    expect(settle).not.toHaveBeenCalled();
    for (const fail of [
      async () => false,
      async () => {
        throw new Error('commit outcome unknown');
      },
    ]) {
      expect(await completeStrictV2Lifecycle(async () => ({ status: 'completed' }), fail)).toEqual({
        status: 'reservation_retained',
        reason: 'settlement_unconfirmed',
      });
    }
  });

  it('registers before worker execution, propagates stop, and unregisters on completion', async () => {
    const registry = new LaunchRegistry();
    let finish!: (result: StrictV2WorkerLifecycleResult) => void;
    const worker = vi.fn((signal: AbortSignal) => {
      expect(registry.has('root')).toBe(true);
      return new Promise<StrictV2WorkerLifecycleResult>((resolve) => {
        finish = resolve;
        signal.addEventListener('abort', () => resolve({ status: 'stopped' }));
      });
    });
    const settle = vi.fn(async () => true);
    const handle = trackStrictV2Lifecycle(registry, 'root', worker, settle);
    expect(registry.has('root')).toBe(true);
    expect(worker).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(worker).toHaveBeenCalledOnce();
    expect(() => trackStrictV2Lifecycle(registry, 'root', worker, settle)).toThrow(
      /already active/,
    );
    expect(worker).toHaveBeenCalledOnce();
    handle.stop();
    expect(await handle.done).toEqual({ status: 'settled', workerStatus: 'stopped' });
    expect(registry.has('root')).toBe(false);
    finish({ status: 'completed' });
  });

  it('keeps an undrained worker registered until it returns and retains its reservation', async () => {
    const registry = new LaunchRegistry();
    let finish!: (result: StrictV2WorkerLifecycleResult) => void;
    const settle = vi.fn(async () => true);
    const handle = trackStrictV2Lifecycle(
      registry,
      'root',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
      settle,
    );
    await Promise.resolve();
    await registry.stopAll(1);
    expect(registry.has('root')).toBe(true);
    finish({ status: 'undrained', reason: 'unknown cleanup' });
    expect(await handle.done).toEqual({ status: 'reservation_retained', reason: 'undrained' });
    expect(registry.has('root')).toBe(false);
    expect(settle).not.toHaveBeenCalled();
  });
});
