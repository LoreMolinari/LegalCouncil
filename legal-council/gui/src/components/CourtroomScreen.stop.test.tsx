// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { api, ApiError, type RunView } from '@/lib/api';
import CourtroomScreen from './CourtroomScreen';

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { getRun: vi.fn(), getTranscriptSince: vi.fn(), stopRun: vi.fn() },
  };
});

const running: RunView = {
  id: 'run-stop',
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

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.mocked(api.getRun).mockResolvedValue(running);
  vi.mocked(api.getTranscriptSince).mockResolvedValue({
    entries: [],
    total: 0,
    limit: 200,
    next_after: 0,
  });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('shows why a stop failed and offers Stop again', async () => {
  vi.mocked(api.stopRun).mockRejectedValue(
    new ApiError('http', 409, 'conflict', 'run is not active here'),
  );
  render(
    <MemoryRouter>
      <CourtroomScreen runId="run-stop" />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Stop run' }));

  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Could not stop the run');
  expect(alert.textContent).toContain('run is not active here');
  expect(screen.getByRole('button', { name: 'Stop run' })).toBeTruthy();
});
