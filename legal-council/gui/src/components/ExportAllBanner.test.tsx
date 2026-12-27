// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { api } from '@/lib/api';
import { ApiError } from '@/lib/api-error';
import ExportAllBanner from './ExportAllBanner';

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof import('@/lib/api')>();
  return { ...actual, api: { exportRun: vi.fn() } };
});
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn() } }));

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.mocked(api.exportRun).mockReset();
  URL.createObjectURL = vi.fn(() => 'blob:export');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('downloads the authenticated parent-run export without opening a new window', async () => {
  vi.mocked(api.exportRun).mockResolvedValue({
    text: '{"transcript":[]}',
    contentType: 'application/json',
  });
  let filename = '';
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    filename = this.download;
  });
  const open = vi.spyOn(window, 'open').mockImplementation(() => null);
  render(
    <MemoryRouter>
      <ExportAllBanner runId="parent-run" />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'export run as JSON' }));
  await waitFor(() => expect(api.exportRun).toHaveBeenCalledWith('parent-run', 'json'));
  await waitFor(() => expect(click).toHaveBeenCalledOnce());
  expect(filename).toBe('legal-council-run-parent-run.json');
  expect(open).not.toHaveBeenCalled();
});

it('reports export failures and allows retry', async () => {
  vi.mocked(api.exportRun)
    .mockRejectedValueOnce(new ApiError('unavailable', 0, 'unavailable', 'Unavailable'))
    .mockResolvedValueOnce({ text: '{}', contentType: 'application/json' });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(
    <MemoryRouter>
      <ExportAllBanner runId="parent-run" />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'export run as JSON' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: i18n.t('common.retry') }));
  await waitFor(() => expect(api.exportRun).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});
