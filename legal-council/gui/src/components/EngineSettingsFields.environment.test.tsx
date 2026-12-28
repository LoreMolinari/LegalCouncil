// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import '@/lib/i18n';
import { type SettingsView } from '@/lib/api';
import { EngineSettingsFields } from './EngineSettingsFields';

const putSettings = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { putSettings: (patch: Record<string, unknown>) => putSettings(patch) },
  };
});

const view: SettingsView = {
  config: {
    default_provider: 'mock',
    default_model: 'model',
    litellm_base_url: 'http://localhost:4000',
    cost_cap_multiplier: '1.5',
    global_budget_usd: '50',
  },
  config_sources: {
    default_provider: 'environment',
    default_model: 'environment',
    litellm_base_url: 'environment',
  },
  providers: [],
  disclaimer_acknowledged: false,
  drafting_model: 'mock',
  litellm_base_url_suggestion: null,
};

afterEach(() => {
  cleanup();
  putSettings.mockReset();
});

describe('environment-controlled engine settings', () => {
  it('disables each overridden field and associates its explanation', () => {
    render(
      <MemoryRouter>
        <EngineSettingsFields view={view} onSaved={() => {}} idPrefix="test" alwaysShowLitellmUrl />
      </MemoryRouter>,
    );
    for (const id of ['provider', 'model', 'litellm-url']) {
      const field = document.getElementById(`test-${id}`) as HTMLInputElement | HTMLSelectElement;
      const hint = document.getElementById(`test-${id}-environment`);
      expect(field.disabled).toBe(true);
      expect(field.getAttribute('aria-describedby')).toContain(hint?.id);
      expect(hint?.textContent).toMatch(/ambiente|environment/i);
    }
    expect(
      (screen.getByLabelText(/Provider IA predefinito|Default AI provider/) as HTMLSelectElement)
        .value,
    ).toBe('mock');
    expect(putSettings).not.toHaveBeenCalled();
  });

  it('keeps non-overridden fields editable in demo mode', async () => {
    putSettings.mockResolvedValue(view);
    render(
      <MemoryRouter>
        <EngineSettingsFields
          view={{ ...view, config_sources: { default_provider: 'environment' } }}
          onSaved={() => {}}
          idPrefix="test"
        />
      </MemoryRouter>,
    );
    const model = screen.getByLabelText(/Modello predefinito|Default model/) as HTMLInputElement;
    expect(model.disabled).toBe(false);
    fireEvent.change(model, { target: { value: 'new-model' } });
    fireEvent.blur(model);
    await vi.waitFor(() =>
      expect(putSettings).toHaveBeenCalledWith({ default_model: 'new-model' }),
    );
  });
});
