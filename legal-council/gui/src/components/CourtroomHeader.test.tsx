// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { api, ApiError, type RunView } from '@/lib/api';
import CourtroomHeader from '@/components/CourtroomHeader';
import { useCourtroomActions } from '@/hooks/useCourtroomActions';
import type { CourtroomHookState } from '@/hooks/useCourtroomState';

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof import('@/lib/api')>();
  return { ...actual, api: { stopRun: vi.fn() } };
});

function runView(overrides: Partial<RunView> = {}): RunView {
  return {
    id: 'run-1',
    case_id: 'case-1',
    procedure_id: 'civil_ordinary',
    n_runs: 1,
    status: 'running',
    created_at: '2026-10-02T10:00:00Z',
    started_at: '2026-10-02T10:00:00Z',
    completed_at: null,
    cost_estimate_usd: 1,
    cost_cap_usd: 2,
    error_message: null,
    active_in_this_process: true,
    spend_usd: 0,
    seats: [],
    ...overrides,
  };
}

/** Wires the stop action into the header the same way useCourtroomState and CourtroomScreen do. */
function Harness({ run, subRunIds = [] }: { run: RunView; subRunIds?: string[] }) {
  const canStopBase = run.active_in_this_process && run.status === 'running';
  const { stopping, stopRequested, stopError, stop } = useCourtroomActions(
    run.id,
    canStopBase,
    run,
  );
  const polling = {
    run,
    connection: 'live',
    lastUpdated: null,
  } as unknown as CourtroomHookState['polling'];
  return (
    <CourtroomHeader
      run={run}
      subRunIds={subRunIds}
      selectedSubRun={subRunIds[0] ?? null}
      selectSubRun={() => {}}
      embedded
      polling={polling}
      canStop={canStopBase && !stopping}
      stopping={stopping}
      stopRequested={stopRequested}
      stopError={stopError}
      isStale={false}
      isPending={false}
      stop={stop}
      t={i18n.t}
    />
  );
}

function renderHarness(run: RunView, subRunIds: string[] = []) {
  return render(
    <MemoryRouter>
      <Harness run={run} subRunIds={subRunIds} />
    </MemoryRouter>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('CourtroomHeader stop', () => {
  it('shows "Stop requested" after a successful stop until the run is terminal', async () => {
    vi.mocked(api.stopRun).mockResolvedValue(undefined);
    const { rerender } = renderHarness(runView());
    fireEvent.click(screen.getByRole('button', { name: i18n.t('room.detail.stop') }));

    expect(await screen.findByText(i18n.t('room.detail.stopRequested'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: i18n.t('room.detail.stop') })).toBeNull();

    rerender(
      <MemoryRouter>
        <Harness run={runView({ status: 'stopped', active_in_this_process: false })} />
      </MemoryRouter>,
    );
    expect(screen.queryByText(i18n.t('room.detail.stopRequested'))).toBeNull();
  });

  it('shows the error and offers Stop again when the request fails', async () => {
    vi.mocked(api.stopRun).mockRejectedValue(
      new ApiError('http', 409, 'conflict', 'run is not active here'),
    );
    renderHarness(runView());
    fireEvent.click(screen.getByRole('button', { name: i18n.t('room.detail.stop') }));

    expect(await screen.findByText(/run is not active here/)).toBeTruthy();
    expect(screen.getByRole('button', { name: i18n.t('room.detail.stop') })).toBeTruthy();
    expect(screen.queryByText(i18n.t('room.detail.stopRequested'))).toBeNull();
  });

  it('numbers sub-run 10 as 10 rather than 0', () => {
    const subRunIds = Array.from({ length: 10 }, (_, i) => `run-abc-${i + 1}`);
    renderHarness(runView({ id: 'run-abc', n_runs: 10 }), subRunIds);
    const options = screen.getAllByRole('option').map((el) => el.textContent);
    expect(options[9]).toMatch(/^Sub-run 10 /);
  });
});
