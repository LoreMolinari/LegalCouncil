// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { ApiError, api, type Dossier } from '@/lib/api';
import { resetSharedReads } from '@/lib/shared-reads';
import { useStore } from '@/lib/store';
import DossierEditor from '@/components/DossierEditor';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      getDossier: vi.fn(),
      saveDossier: vi.fn(),
      draftDossier: vi.fn(),
      finalizeDossier: vi.fn(),
      reopenDossier: vi.fn(),
      getSettings: vi.fn(),
    },
  };
});

const draft: Dossier = {
  case_id: 'case-1',
  facts: 'Fatti di prova',
  issues: '',
  timeline: '',
  finalized: false,
  updated_at: '2026-10-01T10:00:00Z',
};

const renderEditor = () =>
  render(
    <MemoryRouter>
      <DossierEditor caseId="case-1" />
    </MemoryRouter>,
  );

beforeEach(async () => {
  await i18n.changeLanguage('en');
  resetSharedReads();
  vi.mocked(api.getDossier).mockResolvedValue(draft);
  vi.mocked(api.getSettings).mockResolvedValue({
    config: { default_provider: 'openai', default_model: 'gpt-test' },
    drafting_model: 'gpt-test',
  } as Awaited<ReturnType<typeof api.getSettings>>);
  vi.mocked(api.saveDossier).mockImplementation(async (_id, patch) => ({ ...draft, ...patch }));
});

afterEach(() => {
  cleanup();
  resetSharedReads();
  useStore.getState().setApiToken('');
});

describe('DossierEditor', () => {
  it('shows the stored dossier text', async () => {
    renderEditor();
    expect(await screen.findByText('Fatti di prova')).toBeTruthy();
  });

  it('saves the edited sections and returns to reading', async () => {
    renderEditor();
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('dossier.edit') }));
    fireEvent.change(document.getElementById('dossier-facts') as HTMLTextAreaElement, {
      target: { value: 'Nuovi fatti' },
    });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('dossier.save') }));
    await waitFor(() =>
      expect(api.saveDossier).toHaveBeenCalledWith(
        'case-1',
        expect.objectContaining({ facts: 'Nuovi fatti' }),
      ),
    );
    expect(await screen.findByText('Nuovi fatti')).toBeTruthy();
  });

  it('prevents editing while a save is pending and restores editing after failure', async () => {
    let fail!: (reason: Error) => void;
    vi.mocked(api.saveDossier).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    renderEditor();
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('dossier.edit') }));
    const facts = screen.getByRole<HTMLTextAreaElement>('textbox', {
      name: i18n.t('dossier.facts'),
    });
    fireEvent.change(facts, { target: { value: 'Keep this text' } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('dossier.save') }));
    expect(facts.readOnly).toBe(true);

    await act(async () => {
      fail(new Error('Save failed'));
    });
    expect(facts.readOnly).toBe(false);
    expect(facts.value).toBe('Keep this text');
  });

  it('keeps the typed text and shows the server reason under the field it names', async () => {
    vi.mocked(api.saveDossier).mockRejectedValueOnce(
      new ApiError('http', 400, 'validation_failed', 'facts is too long', 'facts'),
    );
    renderEditor();
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('dossier.edit') }));
    const facts = document.getElementById('dossier-facts') as HTMLTextAreaElement;
    fireEvent.change(facts, { target: { value: 'Testo lungo' } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('dossier.save') }));
    expect(await screen.findByText('facts is too long')).toBeTruthy();
    expect(facts.getAttribute('aria-invalid')).toBe('true');
    expect(facts.value).toBe('Testo lungo');
  });

  it('keeps AI drafting off until the disclosure is confirmed', async () => {
    vi.mocked(api.draftDossier).mockResolvedValue(draft);
    renderEditor();
    const run = await screen.findByRole('button', { name: i18n.t('dossier.draft.ai') });
    expect((run as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(i18n.t('dossier.draft.aiConsent')));
    expect((run as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(run);
    await waitFor(() =>
      expect(api.draftDossier).toHaveBeenCalledWith('case-1', {
        mode: 'ai',
        provider_disclosure_confirmed: true,
        expected_provider: 'openai',
        expected_base_url: 'https://api.openai.com/v1',
        expected_model: 'gpt-test',
      }),
    );
  });

  it('reloads the destination and requires fresh consent after a mismatch', async () => {
    vi.mocked(api.draftDossier).mockRejectedValueOnce(
      new ApiError('http', 428, 'confirmation_required', 'Destination changed'),
    );
    renderEditor();
    const run = await screen.findByRole('button', { name: i18n.t('dossier.draft.ai') });
    fireEvent.click(screen.getByLabelText(i18n.t('dossier.draft.aiConsent')));
    vi.mocked(api.getSettings).mockResolvedValueOnce({
      config: {
        default_provider: 'litellm',
        default_model: 'test',
        litellm_base_url: 'https://new-proxy.example/v1',
      },
      drafting_model: 'test',
    } as Awaited<ReturnType<typeof api.getSettings>>);
    fireEvent.click(run);
    expect(
      await screen.findByText((text) => text.includes('https://new-proxy.example/v1')),
    ).toBeTruthy();
    expect(
      (screen.getByLabelText(i18n.t('dossier.draft.aiConsent')) as HTMLInputElement).checked,
    ).toBe(false);
    const updatedRun = screen.getByRole('button', { name: i18n.t('dossier.draft.ai') });
    expect((updatedRun as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(i18n.t('dossier.draft.aiConsent')));
    vi.mocked(api.draftDossier).mockResolvedValueOnce(draft);
    fireEvent.click(updatedRun);
    await waitFor(() =>
      expect(api.draftDossier).toHaveBeenLastCalledWith('case-1', {
        mode: 'ai',
        provider_disclosure_confirmed: true,
        expected_provider: 'litellm',
        expected_base_url: 'https://new-proxy.example/v1',
        expected_model: 'test',
      }),
    );
  });

  it('does not restore consent after switching away from and back to a destination', async () => {
    renderEditor();
    fireEvent.click(await screen.findByLabelText(i18n.t('dossier.draft.aiConsent')));

    vi.mocked(api.getSettings).mockResolvedValueOnce({
      config: { default_provider: 'anthropic', default_model: 'test' },
      drafting_model: 'test',
    } as Awaited<ReturnType<typeof api.getSettings>>);
    act(() => useStore.getState().setApiToken('changed-token'));
    await screen.findByText((text) => text.includes('https://api.anthropic.com/v1'));
    expect(
      (screen.getByLabelText(i18n.t('dossier.draft.aiConsent')) as HTMLInputElement).checked,
    ).toBe(false);

    vi.mocked(api.getSettings).mockResolvedValueOnce({
      config: { default_provider: 'openai', default_model: 'test' },
      drafting_model: 'test',
    } as Awaited<ReturnType<typeof api.getSettings>>);
    act(() => useStore.getState().setApiToken('another-token'));
    await screen.findByText((text) => text.includes('https://api.openai.com/v1'));
    expect(
      (screen.getByLabelText(i18n.t('dossier.draft.aiConsent')) as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByRole('button', { name: i18n.t('dossier.draft.ai') }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it('binds offline mock consent to the empty endpoint', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({
      config: { default_provider: 'mock', default_model: '' },
      drafting_model: 'mock',
    } as Awaited<ReturnType<typeof api.getSettings>>);
    vi.mocked(api.draftDossier).mockResolvedValue(draft);
    renderEditor();
    await screen.findByText((text) => text.includes('Offline mock (no network)'));
    fireEvent.click(screen.getByLabelText(i18n.t('dossier.draft.aiConsent')));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('dossier.draft.ai') }));
    await waitFor(() =>
      expect(api.draftDossier).toHaveBeenLastCalledWith('case-1', {
        mode: 'ai',
        provider_disclosure_confirmed: true,
        expected_provider: 'mock',
        expected_base_url: '',
        expected_model: 'mock',
      }),
    );
  });

  it('warns about a localhost proxy next to the drafting consent', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({
      config: { default_provider: 'litellm', litellm_base_url: 'http://localhost:4000' },
      drafting_model: 'test',
      litellm_base_url_suggestion: 'http://127.0.0.1:4000',
    } as Awaited<ReturnType<typeof api.getSettings>>);
    renderEditor();
    expect(await screen.findByText(/Use http:\/\/127\.0\.0\.1:4000 instead/)).toBeTruthy();
  });

  it.each([
    ['openai', '', 'https://api.openai.com/v1'],
    ['anthropic', '', 'https://api.anthropic.com/v1'],
    ['litellm', 'https://proxy.example/v1', 'https://proxy.example/v1'],
    ['mock', '', 'Offline mock (no network)'],
  ])('shows the %s drafting destination', async (provider, proxy, destination) => {
    vi.mocked(api.getSettings).mockResolvedValue({
      config: { default_provider: provider, default_model: 'test', litellm_base_url: proxy },
      drafting_model: provider === 'mock' ? 'mock' : 'test',
    } as Awaited<ReturnType<typeof api.getSettings>>);
    renderEditor();
    expect(await screen.findByText((text) => text.includes(destination))).toBeTruthy();
  });

  it('discloses and confirms the normalized LiteLLM endpoint', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({
      config: {
        default_provider: 'litellm',
        default_model: 'test',
        litellm_base_url: '  https://proxy.example/v1  ',
      },
      drafting_model: 'test',
    } as Awaited<ReturnType<typeof api.getSettings>>);
    vi.mocked(api.draftDossier).mockResolvedValue(draft);
    renderEditor();
    expect(
      await screen.findByText((text) => text.includes('LiteLLM (https://proxy.example/v1)')),
    ).toBeTruthy();
    fireEvent.click(screen.getByLabelText(i18n.t('dossier.draft.aiConsent')));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('dossier.draft.ai') }));
    await waitFor(() =>
      expect(api.draftDossier).toHaveBeenLastCalledWith('case-1', {
        mode: 'ai',
        provider_disclosure_confirmed: true,
        expected_provider: 'litellm',
        expected_base_url: 'https://proxy.example/v1',
        expected_model: 'test',
      }),
    );
  });

  it('shows and confirms the drafting model, which can differ from the run model', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({
      config: { default_provider: 'openai', default_model: 'gpt-test' },
      drafting_model: 'override-model',
    } as Awaited<ReturnType<typeof api.getSettings>>);
    vi.mocked(api.draftDossier).mockResolvedValue(draft);
    renderEditor();
    expect(await screen.findByText((text) => text.includes('model override-model'))).toBeTruthy();
    fireEvent.click(screen.getByLabelText(i18n.t('dossier.draft.aiConsent')));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('dossier.draft.ai') }));
    await waitFor(() =>
      expect(api.draftDossier).toHaveBeenLastCalledWith('case-1', {
        mode: 'ai',
        provider_disclosure_confirmed: true,
        expected_provider: 'openai',
        expected_base_url: 'https://api.openai.com/v1',
        expected_model: 'override-model',
      }),
    );
  });

  it('does not allow drafting when settings cannot be loaded', async () => {
    vi.mocked(api.getSettings).mockRejectedValue(new Error('unavailable'));
    renderEditor();
    const run = await screen.findByRole('button', { name: i18n.t('dossier.draft.ai') });
    fireEvent.click(screen.getByLabelText(i18n.t('dossier.draft.aiConsent')));
    expect((run as HTMLButtonElement).disabled).toBe(true);
  });

  it('finalizes the dossier when asked', async () => {
    vi.mocked(api.finalizeDossier).mockResolvedValue({ ...draft, finalized: true });
    renderEditor();
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('dossier.finalize') }));
    await waitFor(() => expect(api.finalizeDossier).toHaveBeenCalledWith('case-1'));
    expect(await screen.findByText(i18n.t('dossier.finalized'))).toBeTruthy();
  });
});
