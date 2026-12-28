// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { api, type RunView } from '@/lib/api';
import RunMonitor from '@/components/RunMonitor';

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      getRun: vi.fn(),
      getTranscriptSince: vi.fn(),
      launchRun: vi.fn(),
      stopRun: vi.fn(),
      getSettings: vi.fn(),
      estimatePendingRun: vi.fn(),
    },
  };
});

function run(overrides: Partial<RunView> = {}): RunView {
  return {
    id: 'run-1',
    case_id: 'case-1',
    procedure_id: 'civil_ordinary',
    n_runs: 2,
    status: 'pending',
    created_at: '2026-10-02T10:00:00Z',
    started_at: null,
    completed_at: null,
    cost_estimate_usd: 1.5,
    cost_cap_usd: 3,
    error_message: null,
    active_in_this_process: true,
    spend_usd: 0,
    seats: [],
    ...overrides,
  };
}

function renderMonitor(view: RunView) {
  return render(
    <MemoryRouter>
      <RunMonitor
        runs={[view]}
        selectedRunId={view.id}
        onSelect={() => {}}
        onRunsChanged={() => {}}
        onOpenResults={() => {}}
      />
    </MemoryRouter>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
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

describe('RunMonitor', () => {
  it('launches only after cost confirmation', async () => {
    const pending = run();
    vi.mocked(api.getRun).mockResolvedValue(pending);
    vi.mocked(api.launchRun).mockResolvedValue({ ...pending, status: 'running' });
    vi.mocked(api.getSettings).mockResolvedValue({
      config: {
        default_provider: 'openai',
        default_model: 'gpt-test',
        litellm_base_url: '',
        cost_cap_multiplier: '1.5',
        global_budget_usd: '50',
      },
      config_sources: {},
      disclaimer_acknowledged: false,
      drafting_model: 'gpt-test',
      litellm_base_url_suggestion: null,
      providers: [],
    });
    vi.mocked(api.estimatePendingRun).mockResolvedValue({
      cost_estimate_usd: 1.5,
      cost_per_run_usd: 0.75,
      suggested_cap_usd: 3,
      n_runs: 2,
      breakdown: [],
      priced_model: 'gpt-test',
    });
    renderMonitor(pending);
    const button = await screen.findByRole('button', { name: i18n.t('runs.detail.launch') });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    const confirm = document.getElementById('launch-confirm') as HTMLInputElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    fireEvent.click(button);
    await waitFor(() =>
      expect(api.launchRun).toHaveBeenCalledWith('run-1', {
        provider: 'openai',
        model: 'gpt-test',
        baseUrl: 'https://api.openai.com/v1',
      }),
    );
  });

  it('shows the error and no actions for errored runs', async () => {
    vi.mocked(api.getRun).mockResolvedValue(run({ status: 'errored' }));
    renderMonitor(run({ status: 'errored' }));
    expect(await screen.findByText(i18n.t('runs.detail.errorTitle'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: i18n.t('runs.detail.launch') })).toBeNull();
    expect(screen.queryByRole('button', { name: i18n.t('runs.detail.stop') })).toBeNull();
  });

  it('shows no run detail for a selected id that is not in the runs list', async () => {
    vi.mocked(api.getRun).mockResolvedValue(run({ id: 'other-case-run' }));
    render(
      <MemoryRouter>
        <RunMonitor
          runs={[]}
          selectedRunId="other-case-run"
          onSelect={() => {}}
          onRunsChanged={() => {}}
          onOpenResults={() => {}}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(i18n.t('runs.detail.noRun'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: i18n.t('runs.detail.launch') })).toBeNull();
  });

  it('stops a running simulation', async () => {
    const running = run({ status: 'running' });
    vi.mocked(api.getRun).mockResolvedValue(running);
    vi.mocked(api.stopRun).mockResolvedValue(undefined);
    renderMonitor(running);
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('runs.detail.stop') }));
    await waitFor(() => expect(api.stopRun).toHaveBeenCalledWith('run-1'));
  });
});
