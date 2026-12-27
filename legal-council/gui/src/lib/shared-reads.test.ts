import { afterEach, describe, expect, it, vi } from 'vitest';
import { useStore } from './store';
import {
  forgetShared,
  refreshShared,
  resetSharedReads,
  sharedRead,
  storeShared,
  subscribeShared,
} from './shared-reads';

afterEach(() => {
  resetSharedReads();
  useStore.setState({ apiToken: '' });
});

describe('shared reads', () => {
  it('starts one read for concurrent callers and keeps the value', async () => {
    const load = vi.fn(async () => 'value');
    const [a, b] = await Promise.all([
      sharedRead('settings@t', load),
      sharedRead('settings@t', load),
    ]);
    expect([a, b]).toEqual(['value', 'value']);
    expect(await sharedRead('settings@t', load)).toBe('value');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('storeShared replaces the cached value without a new read', async () => {
    const load = vi.fn(async () => 'server');
    await sharedRead('cases@t', load);
    storeShared('cases@t', 'written');
    expect(await sharedRead('cases@t', load)).toBe('written');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('forgetShared drops every token of that name and nothing else', async () => {
    const load = vi.fn(async () => 1);
    await sharedRead('cases@a', load);
    await sharedRead('cases@b', load);
    await sharedRead('settings@a', load);
    forgetShared('cases');
    await sharedRead('cases@a', load);
    await sharedRead('settings@a', load);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('does not keep a failed read', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce('up');
    await expect(sharedRead('cases@t', load)).rejects.toThrow('down');
    expect(await sharedRead('cases@t', load)).toBe('up');
  });

  it('a new API token starts from fresh reads', async () => {
    const load = vi.fn(async () => 'x');
    useStore.setState({ apiToken: 'first' });
    await sharedRead('settings@first', load);
    useStore.setState({ apiToken: 'second' });
    await sharedRead('settings@second', load);
    await sharedRead('settings@first', load);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('sends a refreshed value to subscribers but drops one a later refresh superseded', async () => {
    let finishOld: (value: string) => void = () => {};
    const seen: string[] = [];
    subscribeShared<string>('settings@session', (value) => seen.push(value));

    const old = refreshShared(
      'settings@session',
      () => new Promise<string>((r) => (finishOld = r)),
    );
    await refreshShared('settings@session', async () => 'newer');
    finishOld('older');
    await old;
    await Promise.resolve();

    expect(seen).toEqual(['newer']);
    expect(await sharedRead('settings@session', async () => 'unused')).toBe('newer');
  });
});
