// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetSharedReads } from '@/lib/shared-reads';
import { useSharedLoad } from './useSharedLoad';

afterEach(() => {
  cleanup();
  resetSharedReads();
});

function Reader({ label, load }: { label: string; load: () => Promise<string> }) {
  const state = useSharedLoad<string>('settings', load);
  return (
    <div>
      <span data-testid={label}>{state.data ?? 'loading'}</span>
      <button type="button" onClick={() => state.setData(`saved by ${label}`)}>
        save {label}
      </button>
      <button type="button" onClick={() => state.reload()}>
        reload {label}
      </button>
    </div>
  );
}

describe('useSharedLoad', () => {
  it('shows a value one screen writes in every other screen that reads the same name', async () => {
    const load = vi.fn(async () => 'server');
    render(
      <>
        <Reader label="setup" load={load} />
        <Reader label="launch" load={load} />
      </>,
    );
    expect(await screen.findAllByText('server')).toHaveLength(2);
    expect(load).toHaveBeenCalledTimes(1);

    act(() => screen.getByText('save setup').click());

    expect(screen.getByTestId('setup').textContent).toBe('saved by setup');
    expect(screen.getByTestId('launch').textContent).toBe('saved by setup');
  });

  it('shows a reloaded value in every screen that reads the same name', async () => {
    const load = vi.fn().mockResolvedValueOnce('stale').mockResolvedValue('fresh');
    render(
      <>
        <Reader label="setup" load={load} />
        <Reader label="launch" load={load} />
      </>,
    );
    expect(await screen.findAllByText('stale')).toHaveLength(2);

    act(() => screen.getByText('reload launch').click());

    expect(await screen.findAllByText('fresh')).toHaveLength(2);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
