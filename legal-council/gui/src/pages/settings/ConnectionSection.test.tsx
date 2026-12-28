// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { useStore } from '@/lib/store';
import ConnectionSection from './ConnectionSection';

vi.mock('@/lib/connection', () => ({
  refreshConnection: vi.fn(async () => 'token_missing'),
}));

const GUI_KEY = 'legal-council.gui-key';
const TOKEN = 'a'.repeat(64);

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  useStore.setState({ apiToken: '' });
});

it('Forget token also drops the GUI key, when the token was pasted rather than fetched', async () => {
  // The key exchange failed, so the user pasted the token; the tab still holds the GUI key.
  sessionStorage.setItem(GUI_KEY, 'k3y');
  useStore.setState({ apiToken: TOKEN });
  render(<ConnectionSection />);

  fireEvent.click(screen.getByRole('button', { name: 'Forget token' }));

  await waitFor(() => expect(useStore.getState().apiToken).toBe(''));
  expect(sessionStorage.getItem(GUI_KEY)).toBeNull();
});
