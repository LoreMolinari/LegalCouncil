// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useAsyncAction } from './useAsyncAction';

afterEach(() => cleanup());

describe('useAsyncAction', () => {
  it('runs the action, reports success and clears busy', async () => {
    const { result } = renderHook(() => useAsyncAction<'save'>());
    let ok = false;
    await act(async () => {
      ok = await result.current.run(async () => {}, 'save');
    });
    expect(ok).toBe(true);
    expect(result.current.busy).toBe(false);
    expect(result.current.pending).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it('keeps a failure in error instead of throwing, and reset clears it', async () => {
    const { result } = renderHook(() => useAsyncAction());
    const failure = new Error('nope');
    let ok = true;
    await act(async () => {
      ok = await result.current.run(async () => {
        throw failure;
      });
    });
    expect(ok).toBe(false);
    expect(result.current.error).toBe(failure);
    act(() => result.current.reset());
    expect(result.current.error).toBeNull();
  });

  it('is busy with the running kind while the action is pending', async () => {
    const { result } = renderHook(() => useAsyncAction<'a' | 'b'>());
    let release: () => void = () => {};
    let done: Promise<boolean> = Promise.resolve(true);
    act(() => {
      done = result.current.run(() => new Promise<void>((resolve) => (release = resolve)), 'b');
    });
    expect(result.current.busy).toBe(true);
    expect(result.current.pending).toBe('b');
    await act(async () => {
      release();
      await done;
    });
    expect(result.current.busy).toBe(false);
  });
});
