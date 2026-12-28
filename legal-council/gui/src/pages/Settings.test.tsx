// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import '@/lib/i18n';
import type { SettingsView } from '@/lib/api';
import { useStore } from '@/lib/store';
import SettingsPage from '@/pages/Settings';
import { resetSharedReads } from '@/lib/shared-reads';

const PROVIDER = /Provider IA predefinito|Default AI provider/;
const MODEL = /Modello predefinito|Default model/;
const URL_LABEL = /URL del proxy LiteLLM|LiteLLM proxy URL/;
const BUDGET = /Budget massimo globale stimato|Estimated budget, global/;
const SAVE = /Salva impostazioni del motore|Save engine settings/;

const putSettings = vi.fn();
let stored: SettingsView;

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      getSettings: vi.fn(async () => stored),
      putSettings: (patch: Record<string, unknown>) => putSettings(patch),
      setProviderKey: vi.fn(async () => stored),
      removeProviderKey: vi.fn(async () => stored),
    },
  };
});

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
    providers: [
      { id: 'openai', key_configured: true, source: 'keychain' },
      { id: 'litellm', key_configured: false, source: 'none' },
    ],
  };
}

function renderPage(): void {
  render(
    <MemoryRouter>
      <SettingsPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  stored = settingsView();
  putSettings.mockReset();
  // The server merges the patch into what it holds, as PUT /settings does.
  putSettings.mockImplementation(async (patch: Partial<SettingsView['config']>) => {
    stored = { ...stored, config: { ...stored.config, ...patch } };
    return stored;
  });
  useStore.setState({ connection: 'connected', apiToken: 'token' });
});

afterEach(() => {
  cleanup();
  resetSharedReads();
  useStore.setState({ connection: 'unknown', apiToken: '' });
});

describe('SettingsPage engine fields', () => {
  it('saves a chosen provider straight away, through the shared engine fields', async () => {
    renderPage();
    const select = (await screen.findByLabelText(PROVIDER)) as HTMLSelectElement;
    expect(select.id).toBe('set-provider');
    fireEvent.change(select, { target: { value: 'anthropic' } });
    await waitFor(() =>
      expect(putSettings).toHaveBeenCalledWith({ default_provider: 'anthropic' }),
    );
  });

  it('saves a trimmed model on blur', async () => {
    renderPage();
    const model = await screen.findByLabelText(MODEL);
    fireEvent.change(model, { target: { value: ' gpt-next ' } });
    fireEvent.blur(model);
    await waitFor(() => expect(putSettings).toHaveBeenCalledWith({ default_model: 'gpt-next' }));
  });

  it('has one LiteLLM proxy URL field when LiteLLM is the provider', async () => {
    stored = settingsView({ default_provider: 'litellm', litellm_base_url: 'http://proxy:4000' });
    renderPage();
    const fields = await screen.findAllByLabelText(URL_LABEL);
    expect(fields).toHaveLength(1);
    expect((fields[0] as HTMLInputElement).value).toBe('http://proxy:4000');
  });

  it('edits the LiteLLM proxy URL while another provider is selected, without changing the provider', async () => {
    renderPage();
    const url = await screen.findByLabelText(URL_LABEL);
    expect((screen.getByLabelText(PROVIDER) as HTMLSelectElement).value).toBe('openai');
    fireEvent.change(url, { target: { value: ' http://proxy:4000 ' } });
    fireEvent.blur(url);
    await waitFor(() =>
      expect(putSettings).toHaveBeenCalledWith({ litellm_base_url: 'http://proxy:4000' }),
    );
    expect(putSettings).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText(PROVIDER) as HTMLSelectElement).value).toBe('openai');
  });

  it('keeps a typed budget when the engine fields save', async () => {
    renderPage();
    const budget = (await screen.findByLabelText(BUDGET)) as HTMLInputElement;
    fireEvent.change(budget, { target: { value: '75' } });
    fireEvent.change(screen.getByLabelText(PROVIDER), { target: { value: 'anthropic' } });
    await waitFor(() =>
      expect((screen.getByLabelText(PROVIDER) as HTMLSelectElement).value).toBe('anthropic'),
    );
    expect(budget.value).toBe('75');
  });

  it('sends only the other changed fields with the save button', async () => {
    renderPage();
    fireEvent.change(await screen.findByLabelText(BUDGET), { target: { value: '75' } });
    fireEvent.click(screen.getByRole('button', { name: SAVE }));
    await waitFor(() => expect(putSettings).toHaveBeenCalledWith({ global_budget_usd: 75 }));
    expect(putSettings).toHaveBeenCalledTimes(1);
  });
});
