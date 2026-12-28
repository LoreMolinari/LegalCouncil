// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { api, ApiError, type CostEstimate, type RunView, type SettingsView } from '@/lib/api';
import { resetSharedReads } from '@/lib/shared-reads';
import RunLaunchPanel from './RunLaunchPanel';
import type { LaunchDestination } from './launch-destination';

type OnLaunch = (expected: LaunchDestination, onDestinationChanged: () => void) => Promise<boolean>;

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof import('@/lib/api')>();
  return { ...actual, api: { getSettings: vi.fn(), estimatePendingRun: vi.fn() } };
});

const pending: RunView = {
  id: 'run-1',
  case_id: 'case-1',
  procedure_id: 'civil_ordinary',
  n_runs: 2,
  status: 'pending',
  created_at: '2026-10-02T10:00:00Z',
  started_at: null,
  completed_at: null,
  // Priced at creation time for a model the settings no longer select.
  cost_estimate_usd: 1.5,
  cost_cap_usd: 3,
  error_message: null,
  active_in_this_process: true,
  spend_usd: 0,
  seats: [],
};

function settingsView(config: Partial<SettingsView['config']>): SettingsView {
  return {
    config: {
      default_provider: 'litellm',
      default_model: 'model-now',
      litellm_base_url: 'http://127.0.0.1:4000',
      cost_cap_multiplier: '1.5',
      global_budget_usd: '50',
      ...config,
    },
    config_sources: {},
    disclaimer_acknowledged: false,
    drafting_model: 'model-now',
    litellm_base_url_suggestion: null,
    providers: [],
  };
}

function estimate(total: number, model: string): CostEstimate {
  return {
    cost_estimate_usd: total,
    cost_per_run_usd: total / 2,
    suggested_cap_usd: total * 2,
    n_runs: 2,
    breakdown: [],
    priced_model: model,
  };
}

function renderPanel(onLaunch = vi.fn<OnLaunch>(async () => true)) {
  render(
    <MemoryRouter>
      <RunLaunchPanel
        run={pending}
        cap="$3.00"
        locale="en-US"
        busy={false}
        launching={false}
        onLaunch={onLaunch}
      />
    </MemoryRouter>,
  );
  return onLaunch;
}

const launchButton = () =>
  screen.getByRole('button', { name: i18n.t('runs.detail.launch') }) as HTMLButtonElement;
const confirmBox = () => document.getElementById('launch-confirm') as HTMLInputElement;

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.mocked(api.getSettings).mockResolvedValue(settingsView({}));
  vi.mocked(api.estimatePendingRun).mockResolvedValue(estimate(7.25, 'model-now'));
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  resetSharedReads();
});

describe('RunLaunchPanel', () => {
  it('shows the destination it will send and an estimate recomputed for it', async () => {
    renderPanel();
    const destination = await screen.findByTestId('launch-destination');
    expect(destination.textContent).toContain('litellm (http://127.0.0.1:4000)');
    expect(destination.textContent).toContain('model-now');
    await waitFor(() => expect(screen.getAllByText(/\$7\.25/).length).toBeGreaterThan(0));
    expect(screen.queryByText(/\$1\.50/)).toBeNull();
    expect(api.estimatePendingRun).toHaveBeenCalledWith('run-1');
  });

  it.each([
    ['litellm', true],
    ['openai', false],
  ])('with %s selected, warns about a localhost proxy: %s', async (provider, warned) => {
    vi.mocked(api.getSettings).mockResolvedValue({
      ...settingsView({ default_provider: provider, litellm_base_url: 'http://localhost:4000' }),
      litellm_base_url_suggestion: 'http://127.0.0.1:4000',
    });
    renderPanel();
    await waitFor(() => expect(confirmBox().disabled).toBe(false));
    const warning = screen.queryByText(/Use http:\/\/127\.0\.0\.1:4000 instead/);
    expect(warning !== null).toBe(warned);
  });

  it('sends the displayed provider, model and endpoint with the confirmation', async () => {
    const onLaunch = renderPanel();
    await waitFor(() => expect(confirmBox().disabled).toBe(false));
    expect(launchButton().disabled).toBe(true);
    fireEvent.click(confirmBox());
    fireEvent.click(launchButton());
    await waitFor(() => expect(onLaunch).toHaveBeenCalledOnce());
    expect(onLaunch.mock.calls[0][0]).toEqual({
      provider: 'litellm',
      model: 'model-now',
      baseUrl: 'http://127.0.0.1:4000',
    });
  });

  it('disables launching until the new settings are estimated after a refusal', async () => {
    let refused: (() => void) | undefined;
    const onLaunch = vi.fn<OnLaunch>(async (_expected, onChanged) => {
      refused = onChanged;
      return false;
    });
    renderPanel(onLaunch);
    await waitFor(() => expect(confirmBox().disabled).toBe(false));
    fireEvent.click(confirmBox());

    let resolveEstimate: (value: CostEstimate) => void = () => {};
    vi.mocked(api.getSettings).mockResolvedValue(settingsView({ default_model: 'model-next' }));
    vi.mocked(api.estimatePendingRun).mockReturnValue(
      new Promise((resolve) => {
        resolveEstimate = resolve;
      }),
    );
    fireEvent.click(launchButton());
    await waitFor(() => expect(refused).toBeDefined());
    refused?.();

    await waitFor(() =>
      expect(screen.getByTestId('launch-destination').textContent).toContain('model-next'),
    );
    expect(launchButton().disabled).toBe(true);
    expect(confirmBox().checked).toBe(false);
    resolveEstimate(estimate(9.5, 'model-next'));
    await waitFor(() => expect(screen.getAllByText(/\$9\.50/).length).toBeGreaterThan(0));
    expect(confirmBox().checked).toBe(false);
    expect(launchButton().disabled).toBe(true);
  });

  it('shows the error when the estimate cannot be made, and does not allow launching', async () => {
    vi.mocked(api.estimatePendingRun).mockRejectedValue(
      new ApiError('http', 500, 'internal_error', 'estimate unavailable'),
    );
    renderPanel();
    await waitFor(() => expect(screen.getByText(/estimate unavailable/)).toBeTruthy());
    expect(confirmBox().disabled).toBe(true);
    expect(launchButton().disabled).toBe(true);
    vi.mocked(api.estimatePendingRun).mockResolvedValue(estimate(7.25, 'model-now'));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.retry') }));
    await waitFor(() => expect(confirmBox().disabled).toBe(false));
    expect(launchButton().disabled).toBe(true);
  });
});
