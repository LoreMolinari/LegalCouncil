// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/lib/i18n';
import { ApiError, type SettingsView } from '@/lib/api';
import { EngineSettingsFields } from '@/components/EngineSettingsFields';

const PROVIDER = /Provider IA predefinito|Default AI provider/;
const MODEL = /Modello predefinito|Default model/;
const URL_LABEL = /URL del proxy LiteLLM|LiteLLM proxy URL/;

const putSettings = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { putSettings: (patch: Record<string, unknown>) => putSettings(patch) },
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
    providers: [],
  };
}

/** Renders the fields the way a screen does: the saved view replaces the one shown. */
function renderFields(initial: SettingsView = settingsView()): {
  onSaved: ReturnType<typeof vi.fn>;
} {
  const onSaved = vi.fn();
  // ErrorNotice links to Settings, so the fields need a router.
  const fields = (view: SettingsView) => (
    <MemoryRouter>
      <EngineSettingsFields view={view} onSaved={onSaved} idPrefix="test" />
    </MemoryRouter>
  );
  const { rerender } = render(fields(initial));
  onSaved.mockImplementation((view: SettingsView) => rerender(fields(view)));
  return { onSaved };
}

beforeEach(() => {
  putSettings.mockReset();
  putSettings.mockImplementation(async (patch: Partial<SettingsView['config']>) =>
    settingsView(patch),
  );
});

afterEach(() => cleanup());

describe('EngineSettingsFields', () => {
  it('suggests the IPv4 loopback address for a local proxy, not localhost', () => {
    renderFields(settingsView({ default_provider: 'litellm' }));
    const url = screen.getByLabelText(URL_LABEL) as HTMLInputElement;
    expect(url.placeholder).toBe('http://127.0.0.1:4000');
    expect(i18n.t('settings.serverSettings.litellmBaseUrlHint')).toContain('http://127.0.0.1:4000');
    expect(i18n.t('settings.serverSettings.litellmBaseUrlHint')).not.toContain('http://localhost');
  });

  it('shows the stored provider and model', () => {
    renderFields();
    expect((screen.getByLabelText(PROVIDER) as HTMLSelectElement).value).toBe('openai');
    expect((screen.getByLabelText(MODEL) as HTMLInputElement).value).toBe('gpt-test');
  });

  it('offers the run providers, and keeps a stored provider outside them visible', () => {
    renderFields(settingsView({ default_provider: 'google' }));
    const select = screen.getByLabelText(PROVIDER) as HTMLSelectElement;
    expect(select.value).toBe('google');
    expect(Array.from(select.options).map((o) => o.value)).toEqual([
      'google',
      'openai',
      'anthropic',
      'litellm',
      'mock',
    ]);
  });

  it('saves a chosen provider straight away and passes the result on', async () => {
    const { onSaved } = renderFields();
    fireEvent.change(screen.getByLabelText(PROVIDER), { target: { value: 'anthropic' } });
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(putSettings).toHaveBeenCalledWith({ default_provider: 'anthropic' });
    expect((screen.getByLabelText(PROVIDER) as HTMLSelectElement).value).toBe('anthropic');
  });

  it('saves the trimmed model on blur, not on each keystroke', async () => {
    renderFields();
    const model = screen.getByLabelText(MODEL);
    fireEvent.change(model, { target: { value: '  claude-test  ' } });
    expect(putSettings).not.toHaveBeenCalled();
    fireEvent.blur(model);
    await waitFor(() => expect(putSettings).toHaveBeenCalledWith({ default_model: 'claude-test' }));
    await waitFor(() => expect((model as HTMLInputElement).value).toBe('claude-test'));
  });

  it('does not save a model that only differs by spaces', () => {
    renderFields();
    const model = screen.getByLabelText(MODEL);
    fireEvent.change(model, { target: { value: 'gpt-test ' } });
    fireEvent.blur(model);
    expect(putSettings).not.toHaveBeenCalled();
    expect((model as HTMLInputElement).value).toBe('gpt-test');
  });

  it('saves on Enter without submitting the surrounding form', async () => {
    const onSubmit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <EngineSettingsFields view={settingsView()} onSaved={() => {}} idPrefix="test" />
      </form>,
    );
    const model = screen.getByLabelText(MODEL);
    model.focus();
    fireEvent.change(model, { target: { value: 'gpt-next' } });
    // jsdom does not submit a form on Enter, so check the browser's default action was cancelled.
    expect(fireEvent.keyDown(model, { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(putSettings).toHaveBeenCalledWith({ default_model: 'gpt-next' }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps a typed model the server refused and shows why under the field', async () => {
    putSettings.mockRejectedValueOnce(
      new ApiError('http', 400, 'validation_failed', 'Invalid default_model: too long'),
    );
    const { onSaved } = renderFields();
    const model = screen.getByLabelText(MODEL) as HTMLInputElement;
    fireEvent.change(model, { target: { value: 'bad-model' } });
    fireEvent.blur(model);
    expect(await screen.findByText('Invalid default_model: too long')).not.toBeNull();
    expect(model.value).toBe('bad-model');
    expect(model.getAttribute('aria-invalid')).toBe('true');
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('shows a failure that names no field below the fields', async () => {
    putSettings.mockRejectedValueOnce(new ApiError('unavailable', 0, 'network', 'Network down'));
    renderFields();
    fireEvent.change(screen.getByLabelText(PROVIDER), { target: { value: 'anthropic' } });
    expect(await screen.findByRole('alert')).not.toBeNull();
    expect((screen.getByLabelText(PROVIDER) as HTMLSelectElement).value).toBe('openai');
  });

  it('shows the proxy URL only for LiteLLM and saves it trimmed on blur', async () => {
    renderFields();
    expect(screen.queryByLabelText(URL_LABEL)).toBeNull();
    fireEvent.change(screen.getByLabelText(PROVIDER), { target: { value: 'litellm' } });
    const url = await screen.findByLabelText(URL_LABEL);
    putSettings.mockImplementation(async (patch: Partial<SettingsView['config']>) =>
      settingsView({ default_provider: 'litellm', ...patch }),
    );
    fireEvent.change(url, { target: { value: ' http://localhost:4000 ' } });
    fireEvent.blur(url);
    await waitFor(() =>
      expect(putSettings).toHaveBeenLastCalledWith({ litellm_base_url: 'http://localhost:4000' }),
    );
  });

  it('shows the proxy URL for any provider when the screen asks for it', () => {
    render(
      <MemoryRouter>
        <EngineSettingsFields
          view={settingsView()}
          onSaved={() => {}}
          idPrefix="test"
          alwaysShowLitellmUrl
        />
      </MemoryRouter>,
    );
    expect((screen.getByLabelText(PROVIDER) as HTMLSelectElement).value).toBe('openai');
    expect(screen.getByLabelText(URL_LABEL)).not.toBeNull();
  });

  it('applies saves in order, so an earlier response cannot overwrite a later one', async () => {
    let releaseFirst: () => void = () => {};
    putSettings.mockImplementationOnce(
      (patch: Partial<SettingsView['config']>) =>
        new Promise<SettingsView>((resolve) => {
          releaseFirst = () => resolve(settingsView(patch));
        }),
    );
    const { onSaved } = renderFields();
    const model = screen.getByLabelText(MODEL);
    fireEvent.change(model, { target: { value: 'gpt-next' } });
    fireEvent.blur(model);
    fireEvent.change(screen.getByLabelText(PROVIDER), { target: { value: 'anthropic' } });
    await waitFor(() => expect(putSettings).toHaveBeenCalledTimes(1));
    releaseFirst();
    await waitFor(() => expect(putSettings).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
    expect(putSettings.mock.calls.map(([patch]) => patch)).toEqual([
      { default_model: 'gpt-next' },
      { default_provider: 'anthropic' },
    ]);
  });
});

describe('a localhost proxy address', () => {
  it('shows the warning once the server has saved the address, tied to the field', async () => {
    await i18n.changeLanguage('en');
    const url = 'http://localhost:4000';
    putSettings.mockResolvedValue({
      ...settingsView({ default_provider: 'litellm', litellm_base_url: url }),
      litellm_base_url_suggestion: 'http://127.0.0.1:4000',
    });
    renderFields(settingsView({ default_provider: 'litellm' }));
    const field = document.getElementById('test-litellm-url') as HTMLInputElement;
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(field, { target: { value: url } });
    fireEvent.blur(field);
    const warning = await screen.findByText(/Use http:\/\/127\.0\.0\.1:4000 instead/);
    expect(field.getAttribute('aria-describedby')).toContain(warning.id);
  });
});
