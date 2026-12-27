// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import type { RunView } from '@/lib/api';
import { MemoryRouter } from 'react-router-dom';
import CrossRunComparison from '@/components/CrossRunComparison';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: { compareRuns: vi.fn() } };
});

function run(id: string): RunView {
  return {
    id,
    case_id: 'case-1',
    procedure_id: 'civil-v2',
    n_runs: 1,
    status: 'completed',
    created_at: '2026-10-17T10:00:00Z',
    started_at: '2026-10-17T10:01:00Z',
    completed_at: '2026-10-17T10:05:00Z',
    cost_estimate_usd: 1,
    cost_cap_usd: 2,
    error_message: null,
    active_in_this_process: false,
    spend_usd: 0.5,
    seats: [],
  };
}

afterEach(() => cleanup());

describe('CrossRunComparison', () => {
  it('fills both run selects when runs arrive after the first render', () => {
    const { rerender } = render(
      <MemoryRouter>
        <CrossRunComparison runs={[]} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('combobox')).toBeNull();

    rerender(
      <MemoryRouter>
        <CrossRunComparison runs={[run('run-aaaaaaaa-1'), run('run-bbbbbbbb-2')]} />
      </MemoryRouter>,
    );

    const [left, right] = screen.getAllByRole('combobox') as HTMLSelectElement[];
    expect(left.value).toBe('run-bbbbbbbb-2');
    expect(right.value).toBe('run-aaaaaaaa-1');
    expect(
      (screen.getByRole('button', { name: /compare|confronta/i }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });
});
