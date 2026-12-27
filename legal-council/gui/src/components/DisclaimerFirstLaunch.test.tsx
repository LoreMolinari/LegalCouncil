// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import i18n from '@/lib/i18n';
import DisclaimerFirstLaunch from './DisclaimerFirstLaunch';

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('it');
});

describe('first-launch privacy disclosure', () => {
  it.each([
    [
      'en',
      /AI drafting sends extracted text to the selected provider after your confirmation/,
      /simulations send dossier text to the selected provider/,
      /mock provider operates offline, but a proxy may forward text elsewhere/,
    ],
    [
      'it',
      /La bozza IA invia il testo estratto al provider selezionato dopo la tua conferma/,
      /le simulazioni inviano al provider selezionato il testo del dossier/,
      /Il provider mock opera senza rete, ma un proxy può inoltrare il testo altrove/,
    ],
  ])('explains drafting and simulation data flows in %s', async (language, draft, run, proxy) => {
    await i18n.changeLanguage(language);
    render(<DisclaimerFirstLaunch />);

    expect(screen.getByText(draft)).toBeTruthy();
    expect(screen.getByText(run)).toBeTruthy();
    expect(screen.getByText(proxy)).toBeTruthy();
  });
});
