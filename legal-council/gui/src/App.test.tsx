// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useNavigate, type NavigateFunction } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { api, type RunView } from '@/lib/api';
import { useStore } from '@/lib/store';
import { resetSharedReads } from '@/lib/shared-reads';
import App from './App';

vi.mock('@/lib/connection', () => ({
  adoptDevToken: vi.fn(async () => false),
  refreshConnection: vi.fn(async () => 'connected'),
}));

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { getRun: vi.fn(), getTranscriptSince: vi.fn(), stopRun: vi.fn() },
  };
});

function runningRun(id: string): RunView {
  return {
    id,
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
  };
}

let navigate: NavigateFunction | undefined;
function CaptureNavigate() {
  navigate = useNavigate();
  return null;
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  useStore.setState({ disclaimerAcknowledged: true });
  vi.mocked(api.getRun).mockImplementation(async (id: string) => runningRun(id));
  vi.mocked(api.getTranscriptSince).mockResolvedValue({
    entries: [],
    total: 0,
    limit: 200,
    next_after: 0,
  });
  vi.mocked(api.stopRun).mockResolvedValue(undefined as never);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  resetSharedReads();
  navigate = undefined;
});

it('offers Stop again when the room switches to another run', async () => {
  render(
    <MemoryRouter initialEntries={['/room/run-a']}>
      <CaptureNavigate />
      <App />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Stop run' }));
  expect(await screen.findByText(/Stop requested/)).toBeTruthy();
  expect(api.stopRun).toHaveBeenCalledWith('run-a');

  act(() => navigate!('/room/run-b'));

  expect(await screen.findByRole('button', { name: 'Stop run' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Stop run' }));
  expect(api.stopRun).toHaveBeenLastCalledWith('run-b');
});
