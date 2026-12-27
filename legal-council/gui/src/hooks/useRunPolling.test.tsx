// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type RunView } from '@/lib/api';
import { setPolledRun, useRunPolling } from './useRunPolling';
import {
  run,
  flush,
  advance,
  entry,
  feed,
  withSeats,
  unavailable,
} from './run-polling-test-fixtures';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { getRun: vi.fn(), getTranscriptSince: vi.fn() },
  };
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(api.getTranscriptSince).mockResolvedValue({
    entries: [],
    total: 0,
    limit: 200,
    next_after: 0,
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('useRunPolling', () => {
  it('polls a run once per tick however many components watch it', async () => {
    vi.mocked(api.getRun).mockResolvedValue(run('running'));
    const first = renderHook(() => useRunPolling('run-1'));
    const second = renderHook(() => useRunPolling('run-1'));
    await flush();
    expect(first.result.current.run?.status).toBe('running');
    expect(second.result.current.run?.status).toBe('running');
    expect(api.getRun).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(api.getRun).toHaveBeenCalledTimes(2);
    expect(api.getTranscriptSince).toHaveBeenLastCalledWith('run-1', 0, 200);
  });

  it('stops polling once the run is terminal', async () => {
    vi.mocked(api.getRun).mockResolvedValue(run('completed'));
    const onTick = vi.fn();
    renderHook(() => useRunPolling('run-1', { onTick }));
    await flush();
    expect(onTick).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    // One status read plus the final metadata refresh, then nothing more.
    expect(api.getRun).toHaveBeenCalledTimes(2);
  });

  it('resumes polling from the existing transcript cursor after an errored run', async () => {
    vi.mocked(api.getRun).mockResolvedValue(run('errored'));
    vi.mocked(api.getTranscriptSince).mockResolvedValueOnce(feed([entry(1)], 7));
    const { result } = renderHook(() => useRunPolling('run-1'));
    await flush();
    await advance(10000);
    expect(api.getRun).toHaveBeenCalledTimes(2);

    vi.mocked(api.getRun).mockResolvedValue(run('running'));
    vi.mocked(api.getTranscriptSince).mockResolvedValueOnce(feed([entry(2)], 8));
    act(() => setPolledRun('run-1', run('running')));
    await flush();
    expect(api.getTranscriptSince).toHaveBeenLastCalledWith('run-1', 7, 200);
    expect(result.current.entries.map((e) => e.id)).toEqual(['sub-1-e1', 'sub-1-e2']);
    vi.mocked(api.getRun).mockResolvedValue(run('completed'));
    await advance(1500);
    expect(result.current.run?.status).toBe('completed');
    const calls = vi.mocked(api.getRun).mock.calls.length;
    await advance(10000);
    expect(api.getRun).toHaveBeenCalledTimes(calls);
  });

  it('drains the existing cursor when reconciliation finds a completed run', async () => {
    vi.mocked(api.getRun).mockResolvedValue(run('errored'));
    vi.mocked(api.getTranscriptSince).mockResolvedValueOnce(feed([entry(1)], 7));
    const { result } = renderHook(() => useRunPolling('run-1'));
    await flush();
    vi.mocked(api.getRun).mockResolvedValue(run('completed'));
    vi.mocked(api.getTranscriptSince).mockResolvedValueOnce(feed([entry(2)], 8));
    act(() => setPolledRun('run-1', run('completed')));
    await flush();
    expect(api.getTranscriptSince).toHaveBeenLastCalledWith('run-1', 7, 200);
    expect(result.current.entries.map((e) => e.id)).toEqual(['sub-1-e1', 'sub-1-e2']);
    expect(result.current.run?.status).toBe('completed');
  });

  it('ignores an older in-flight read after a mutation', async () => {
    let resolve!: (r: RunView) => void;
    vi.mocked(api.getRun)
      .mockReturnValueOnce(new Promise<RunView>((r) => (resolve = r)))
      .mockResolvedValue(run('running'));
    const { result } = renderHook(() => useRunPolling('run-1'));
    await flush();
    act(() => setPolledRun('run-1', run('running')));
    await flush();
    resolve(run('errored'));
    await flush();
    expect(result.current.run?.status).toBe('running');
    await advance(1500);
    expect(api.getRun).toHaveBeenCalledTimes(3);
  });

  it('stops the timer when the last subscriber leaves', async () => {
    vi.mocked(api.getRun).mockResolvedValue(run('running'));
    const watcher = renderHook(() => useRunPolling('run-1'));
    await flush();
    watcher.unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(api.getRun).toHaveBeenCalledTimes(1);
  });

  it('catches up from after=0 immediately on a pending run, then follows it once launched elsewhere', async () => {
    vi.mocked(api.getRun).mockResolvedValueOnce(run('pending')).mockResolvedValue(run('running'));
    const { result } = renderHook(() => useRunPolling('run-1'));
    await flush();
    expect(api.getTranscriptSince).toHaveBeenCalledWith('run-1', 0, 200);
    expect(result.current.run?.status).toBe('pending');
    expect(result.current.entries).toEqual([]);

    vi.mocked(api.getTranscriptSince).mockResolvedValueOnce(feed([entry(1)], 1));
    await advance(1500);
    expect(result.current.run?.status).toBe('running');
    expect(result.current.entries.map((e) => e.id)).toEqual(['sub-1-e1']);
  });

  it('drains an already-completed run, refreshes metadata, then stops', async () => {
    vi.mocked(api.getRun).mockResolvedValue(run('completed'));
    vi.mocked(api.getTranscriptSince).mockResolvedValueOnce(feed([entry(1), entry(2)], 2));
    const { result } = renderHook(() => useRunPolling('run-1'));
    await flush();
    expect(result.current.entries).toHaveLength(2);
    expect(result.current.incompleteFinalRead).toBe(false);
    expect(api.getRun).toHaveBeenCalledTimes(2);
    await advance(60000);
    expect(api.getRun).toHaveBeenCalledTimes(2);
  });

  it('drains a multi-page backlog without waiting, dedupes by id and uses only next_after', async () => {
    vi.mocked(api.getRun).mockResolvedValue(run('running'));
    const page1 = Array.from({ length: 200 }, (_, i) => entry(i + 1));
    // next_after deliberately differs from the entry count/sequence.
    vi.mocked(api.getTranscriptSince)
      .mockResolvedValueOnce(feed(page1, 250, 203))
      .mockResolvedValueOnce(feed([page1[199], entry(201), entry(202)], 260, 203));
    const { result } = renderHook(() => useRunPolling('run-1'));
    await flush();
    expect(api.getTranscriptSince).toHaveBeenNthCalledWith(1, 'run-1', 0, 200);
    expect(api.getTranscriptSince).toHaveBeenNthCalledWith(2, 'run-1', 250, 200);
    expect(
      result.current.entries.map((e) => e.id).filter((id) => id === 'sub-1-e200'),
    ).toHaveLength(1);
    expect(result.current.entries).toHaveLength(200); // flat display tail
    expect(result.current.entries.at(-1)?.id).toBe('sub-1-e202');
    await advance(1500);
    expect(api.getTranscriptSince).toHaveBeenLastCalledWith('run-1', 260, 200);
  });

  it('drains unread final entries after a terminal status and refreshes metadata', async () => {
    vi.mocked(api.getRun).mockResolvedValue(run('stopped_at_cap'));
    vi.mocked(api.getTranscriptSince).mockResolvedValueOnce(feed([entry(1)], 1));
    const final = { ...run('stopped_at_cap'), spend_usd: 9 };
    vi.mocked(api.getRun).mockResolvedValueOnce(run('stopped_at_cap')).mockResolvedValueOnce(final);
    const { result } = renderHook(() => useRunPolling('run-1'));
    await flush();
    expect(result.current.entries).toHaveLength(1);
    expect(result.current.run?.spend_usd).toBe(9);
  });

  it('marks the final read incomplete when it fails and retries it', async () => {
    vi.mocked(api.getRun).mockResolvedValue(run('completed'));
    vi.mocked(api.getTranscriptSince)
      .mockRejectedValueOnce(unavailable())
      .mockResolvedValueOnce(feed([entry(1)], 1));
    const { result } = renderHook(() => useRunPolling('run-1'));
    await flush();
    expect(result.current.incompleteFinalRead).toBe(true);
    expect(result.current.connection).toBe('stale');
    await advance(5000);
    expect(result.current.incompleteFinalRead).toBe(false);
    expect(result.current.entries).toHaveLength(1);
    const calls = vi.mocked(api.getRun).mock.calls.length;
    await advance(60000);
    expect(api.getRun).toHaveBeenCalledTimes(calls);
  });

  it('refreshes seats after new entries arrive', async () => {
    vi.mocked(api.getRun)
      .mockResolvedValueOnce(withSeats(run('running'), ['judge']))
      .mockResolvedValue(withSeats(run('running'), ['judge', 'witness']));
    vi.mocked(api.getTranscriptSince).mockResolvedValueOnce(feed([entry(1)], 1));
    const { result } = renderHook(() => useRunPolling('run-1'));
    await flush();
    expect(result.current.seats.map((x) => x.id)).toEqual(['judge', 'witness']);
    expect(result.current.entriesBySubRun['sub-1']).toHaveLength(1);
  });
});
