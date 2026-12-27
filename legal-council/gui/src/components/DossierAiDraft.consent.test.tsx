// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import DossierAiDraft from './DossierAiDraft';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

afterEach(cleanup);

describe('AI drafting consent', () => {
  it('requires fresh consent when the destination changes and changes back', () => {
    const onDraft = vi.fn();
    const destination = (name: string) => (
      <DossierAiDraft
        key={JSON.stringify(['case-1', name])}
        destinationKey={name}
        providerText={name}
        disabled={false}
        pending={false}
        onDraft={onDraft}
      />
    );
    const { rerender } = render(destination('openai'));
    fireEvent.click(screen.getByLabelText(i18n.t('dossier.draft.aiConsent')));
    expect(
      (screen.getByRole('button', { name: i18n.t('dossier.draft.ai') }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    rerender(destination('litellm'));
    expect(
      (screen.getByLabelText(i18n.t('dossier.draft.aiConsent')) as HTMLInputElement).checked,
    ).toBe(false);
    rerender(destination('openai'));
    expect(
      (screen.getByLabelText(i18n.t('dossier.draft.aiConsent')) as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByRole('button', { name: i18n.t('dossier.draft.ai') }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(onDraft).not.toHaveBeenCalled();
  });

  it('consumes consent when a draft is requested', () => {
    const onDraft = vi.fn();
    render(
      <DossierAiDraft
        destinationKey="openai"
        providerText="openai"
        disabled={false}
        pending={false}
        onDraft={onDraft}
      />,
    );
    fireEvent.click(screen.getByLabelText(i18n.t('dossier.draft.aiConsent')));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('dossier.draft.ai') }));
    expect(onDraft).toHaveBeenCalledOnce();
    expect(
      (screen.getByLabelText(i18n.t('dossier.draft.aiConsent')) as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByRole('button', { name: i18n.t('dossier.draft.ai') }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});
