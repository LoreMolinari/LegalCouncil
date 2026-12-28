// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { api, type SettingsView } from '@/lib/api';
import RunSetup from '@/components/RunSetup';
import { resetSharedReads } from '@/lib/shared-reads';

const putSettings = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      listProcedures: vi.fn(async () => [
        { id: 'civil_ordinary', type: 'civil', label_it: 'Rito ordinario', version: 2 },
        { id: 'penal_dibattimento', type: 'penal', label_it: 'Dibattimento', version: 1 },
        { id: 'civil_summary', type: 'civil', label_it: 'Rito semplificato', version: 1 },
      ]),
      getSettings: vi.fn(async () => settingsView()),
      putSettings: (patch: Record<string, unknown>) => putSettings(patch),
      estimateRun: vi.fn(),
    },
  };
});

// RunSetup shows errors through ErrorNotice, which needs a router.
function renderInRouter(ui: ReactElement) {
  return render(ui, { wrapper: MemoryRouter });
}

function settingsView(config: Partial<SettingsView['config']> = {}): SettingsView {
  return {
    config: {
      default_provider: 'openai',
      default_model: 'gpt-test',
      litellm_base_url: '',
      cost_cap_multiplier: '1.5',
      global_budget_usd: '50',
      ...config,
    },
    config_sources: {},
    disclaimer_acknowledged: false,
    drafting_model: 'gpt-test',
    litellm_base_url_suggestion: null,
    providers: [],
  };
}

beforeEach(() => {
  putSettings.mockReset();
  putSettings.mockImplementation(async (patch: Partial<SettingsView['config']>) =>
    settingsView(patch),
  );
});

afterEach(() => {
  cleanup();
  resetSharedReads();
});

describe('RunSetup engine selection', () => {
  it('shows the provider and model the launch will use', async () => {
    renderInRouter(
      <RunSetup caseId="case-1" procedureType="civil" dossierFinalized onCreated={() => {}} />,
    );
    expect(
      ((await screen.findByLabelText(/Modello predefinito|Default model/)) as HTMLInputElement)
        .value,
    ).toBe('gpt-test');
    expect(
      (screen.getByLabelText(/Provider IA predefinito|Default AI provider/) as HTMLSelectElement)
        .value,
    ).toBe('openai');
  });

  it('saves a new provider straight away', async () => {
    renderInRouter(
      <RunSetup caseId="case-1" procedureType="civil" dossierFinalized onCreated={() => {}} />,
    );
    const select = await screen.findByLabelText(/Provider IA predefinito|Default AI provider/);
    fireEvent.change(select, { target: { value: 'anthropic' } });
    await waitFor(() =>
      expect(putSettings).toHaveBeenCalledWith({ default_provider: 'anthropic' }),
    );
  });

  it('saves a changed model when the field loses focus, not on every keystroke', async () => {
    renderInRouter(
      <RunSetup caseId="case-1" procedureType="civil" dossierFinalized onCreated={() => {}} />,
    );
    const model = await screen.findByLabelText(/Modello predefinito|Default model/);
    fireEvent.change(model, { target: { value: 'claude-sonnet-5-5' } });
    expect(putSettings).not.toHaveBeenCalled();
    fireEvent.blur(model);
    await waitFor(() =>
      expect(putSettings).toHaveBeenCalledWith({ default_model: 'claude-sonnet-5-5' }),
    );
  });

  it('does not save when the model is unchanged', async () => {
    renderInRouter(
      <RunSetup caseId="case-1" procedureType="civil" dossierFinalized onCreated={() => {}} />,
    );
    const model = await screen.findByLabelText(/Modello predefinito|Default model/);
    fireEvent.focus(model);
    fireEvent.blur(model);
    expect(putSettings).not.toHaveBeenCalled();
  });

  it('shows the proxy URL only for LiteLLM', async () => {
    renderInRouter(
      <RunSetup caseId="case-1" procedureType="civil" dossierFinalized onCreated={() => {}} />,
    );
    expect(screen.queryByLabelText(/URL del proxy LiteLLM|LiteLLM proxy URL/)).toBeNull();
    fireEvent.change(await screen.findByLabelText(/Provider IA predefinito|Default AI provider/), {
      target: { value: 'litellm' },
    });
    await waitFor(() => expect(putSettings).toHaveBeenCalledWith({ default_provider: 'litellm' }));
    expect(await screen.findByLabelText(/URL del proxy LiteLLM|LiteLLM proxy URL/)).not.toBeNull();
  });

  it('saves the model on Enter without starting an estimate', async () => {
    renderInRouter(
      <RunSetup caseId="case-1" procedureType="civil" dossierFinalized onCreated={() => {}} />,
    );
    const model = await screen.findByLabelText(/Modello predefinito|Default model/);
    model.focus();
    fireEvent.change(model, { target: { value: 'gpt-next' } });
    // jsdom does not submit a form on Enter, so check the browser's default action was cancelled.
    expect(fireEvent.keyDown(model, { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(putSettings).toHaveBeenCalledWith({ default_model: 'gpt-next' }));
    expect(api.estimateRun).not.toHaveBeenCalled();
  });
});

describe('RunSetup procedure choice', () => {
  const options = () =>
    Array.from(
      (screen.getByLabelText(/^Procedura|^Procedure/) as HTMLSelectElement).options,
      (o) => o.value,
    );

  it('offers only the procedures of the case type and estimates with the first one', async () => {
    vi.mocked(api.estimateRun).mockReset();
    vi.mocked(api.estimateRun).mockRejectedValue(new Error('stop'));
    renderInRouter(
      <RunSetup caseId="case-1" procedureType="penal" dossierFinalized onCreated={() => {}} />,
    );
    const select = (await screen.findByLabelText(/^Procedura|^Procedure/)) as HTMLSelectElement;
    expect(options()).toEqual(['penal_dibattimento']);
    expect(select.value).toBe('penal_dibattimento');
    fireEvent.submit(select.form!);
    await waitFor(() =>
      expect(api.estimateRun).toHaveBeenCalledWith('case-1', {
        procedure_id: 'penal_dibattimento',
        n_runs: 1,
      }),
    );
    expect(await screen.findByRole('alert')).not.toBeNull();
  });

  it('drops a choice that does not apply to the case type', async () => {
    const { rerender } = renderInRouter(
      <RunSetup caseId="case-1" procedureType="civil" dossierFinalized onCreated={() => {}} />,
    );
    const select = (await screen.findByLabelText(/^Procedura|^Procedure/)) as HTMLSelectElement;
    expect(options()).toEqual(['civil_ordinary', 'civil_summary']);
    fireEvent.change(select, { target: { value: 'civil_summary' } });
    expect(select.value).toBe('civil_summary');
    rerender(
      <RunSetup caseId="case-2" procedureType="penal" dossierFinalized onCreated={() => {}} />,
    );
    expect(
      ((await screen.findByLabelText(/^Procedura|^Procedure/)) as HTMLSelectElement).value,
    ).toBe('penal_dibattimento');
  });
});
