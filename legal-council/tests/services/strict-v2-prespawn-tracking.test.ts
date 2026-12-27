import { describe, expect, it, vi } from 'vitest';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { trackStrictV2Prespawn } from '../../src/services/strict-v2-prespawn-tracking.js';

describe('pre-spawn resume tracking', () => {
  it('registers before spawning, holds ownership through settlement, and unregisters', async () => {
    const registry = new LaunchRegistry();
    let finish!: (outcome: string) => void;
    const stop = vi.fn();
    const start = vi.fn(() => {
      expect(registry.has('root')).toBe(true);
      return {
        ready: Promise.resolve('ready'),
        done: new Promise<string>((resolve) => {
          finish = resolve;
        }),
        stop,
      };
    });
    const handle = trackStrictV2Prespawn(registry, 'root', start);
    expect(registry.has('root')).toBe(true);
    expect(start).not.toHaveBeenCalled();
    expect(() => trackStrictV2Prespawn(registry, 'root', start)).toThrow(/already active/);
    expect(await handle.ready).toBe('ready');
    expect(start).toHaveBeenCalledOnce();
    await registry.stopAll(1);
    expect(stop).toHaveBeenCalledOnce();
    expect(registry.has('root')).toBe(true);
    finish('reservation_retained');
    expect(await handle.done).toBe('reservation_retained');
    expect(registry.has('root')).toBe(false);
  });

  it('does not spawn when stopped before startup', async () => {
    const registry = new LaunchRegistry();
    const start = vi.fn(() => ({
      ready: Promise.resolve('ready'),
      done: Promise.resolve('done'),
      stop: vi.fn(),
    }));
    const handle = trackStrictV2Prespawn(registry, 'root', start);
    handle.stop();
    await expect(handle.ready).rejects.toThrow(/stopped before startup/);
    await expect(handle.done).rejects.toThrow(/stopped before startup/);
    expect(start).not.toHaveBeenCalled();
    expect(registry.has('root')).toBe(false);
  });

  it('unregisters after synchronous startup failure', async () => {
    const registry = new LaunchRegistry();
    const handle = trackStrictV2Prespawn(registry, 'root', () => {
      throw new Error('startup failure');
    });
    await expect(handle.ready).rejects.toThrow('startup failure');
    await expect(handle.done).rejects.toThrow('startup failure');
    expect(registry.has('root')).toBe(false);
  });
});
