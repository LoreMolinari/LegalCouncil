import { describe, expect, it, vi } from 'vitest';
import {
  callDrained,
  clearDraining,
  markDraining,
} from '../../src/engine/strict-worker-transport.js';
import { UndrainedTransport } from '../../src/engine/strict-worker-contract.js';

const params = { role: 'judge', tier: 1, prompt: 'test' };

describe('strict transport drain', () => {
  it('refuses calls during an explicitly marked process drain', async () => {
    const callOnce = vi.fn();
    markDraining();
    try {
      await expect(callDrained({ callOnce, drain: async () => {} }, params)).rejects.toBeInstanceOf(
        UndrainedTransport,
      );
      expect(callOnce).not.toHaveBeenCalled();
    } finally {
      clearDraining();
    }
  });

  it('shares the process drain marker across duplicate module imports', async () => {
    const duplicatePath = '../../src/engine/strict-worker-transport.js?duplicate';
    const duplicate = (await import(
      duplicatePath
    )) as typeof import('../../src/engine/strict-worker-transport.js');
    const callOnce = vi.fn();
    markDraining();
    try {
      expect(duplicate.isPidDraining()).toBe(true);
      await expect(
        duplicate.callDrained({ callOnce, drain: async () => {} }, params),
      ).rejects.toBeInstanceOf(UndrainedTransport);
      expect(callOnce).not.toHaveBeenCalled();
      duplicate.clearDraining();
      expect(duplicate.isPidDraining()).toBe(false);
    } finally {
      clearDraining();
    }
  });

  it('waits for cleanup before exposing a failed request and preserves its lower bound', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const failure = Object.assign(new Error('request failed'), { costUsd: 0.5 });
    const callOnce = vi.fn(async () => {
      throw failure;
    });
    const pending = callDrained(
      {
        callOnce,
        drain: async () => {
          entered();
          await held;
        },
      },
      params,
    );
    let settled = false;
    const observed = pending.catch((error: unknown) => {
      settled = true;
      return error;
    });
    await started;
    expect(settled).toBe(false);
    release();
    expect(await observed).toBe(failure);
    expect(callOnce).toHaveBeenCalledTimes(1);
  });

  it('reports an unconfirmed drain rather than a successful or failed result', async () => {
    const callOnce = vi.fn(async () => ({
      content: 'answer',
      isAiGenerated: true,
      costComplete: true,
    }));
    await expect(
      callDrained(
        {
          callOnce,
          drain: async () => {
            throw new Error('cleanup');
          },
        },
        params,
      ),
    ).rejects.toBeInstanceOf(UndrainedTransport);
    expect(callOnce).toHaveBeenCalledTimes(1);
  });
});
