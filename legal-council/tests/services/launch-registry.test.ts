import { describe, expect, it, vi } from 'vitest';
import { LaunchRegistry } from '../../src/services/launch-registry.js';

describe('launch registry attempt ownership', () => {
  it('does not let a late attempt unregister its replacement', () => {
    const registry = new LaunchRegistry();
    const first = Promise.resolve();
    const second = Promise.resolve();
    expect(registry.register('run', { done: first, stopGracefully: () => {} })).toBe(true);
    expect(registry.register('run', { done: second, stopGracefully: () => {} })).toBe(false);
    registry.unregister('run', first);
    expect(registry.register('run', { done: second, stopGracefully: () => {} })).toBe(true);
    registry.unregister('run', first);
    expect(registry.get('run')?.done).toBe(second);
    registry.unregister('run', second);
    expect(registry.has('run')).toBe(false);
  });

  it('keeps a timed-out worker visible until it settles', async () => {
    const registry = new LaunchRegistry();
    const stopGracefully = vi.fn();
    let resolve!: () => void;
    const done = new Promise<void>((r) => {
      resolve = r;
    });
    registry.register('run', { done, stopGracefully });
    await registry.stopAll(1);
    expect(stopGracefully).toHaveBeenCalledOnce();
    expect(registry.has('run')).toBe(true);
    resolve();
    await done;
    registry.unregister('run', done);
    expect(registry.has('run')).toBe(false);
  });
});
