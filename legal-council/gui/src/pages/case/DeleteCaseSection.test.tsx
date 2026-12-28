// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { api } from '@/lib/api';
import { useSharedLoad } from '@/hooks/useSharedLoad';
import { resetSharedReads } from '@/lib/shared-reads';
import DeleteCaseSection from './DeleteCaseSection';

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof import('@/lib/api')>();
  return { ...actual, api: { deleteCase: vi.fn(), listDocuments: vi.fn() } };
});

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.mocked(api.deleteCase).mockResolvedValue(undefined as never);
  vi.mocked(api.listDocuments).mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  resetSharedReads();
});

/** Mounts a reader of the case's document list, the way the documents tab does. */
async function readDocuments(caseId: string): Promise<void> {
  const { result, unmount } = renderHook(() =>
    useSharedLoad(`documents:${caseId}`, () => api.listDocuments(caseId)),
  );
  await waitFor(() => expect(result.current.data).toEqual([]));
  unmount();
}

it('forgets the deleted case document list, so a case with the same ID reads it again', async () => {
  await readDocuments('case-1');
  expect(api.listDocuments).toHaveBeenCalledTimes(1);

  render(
    <MemoryRouter>
      <DeleteCaseSection caseId="case-1" runs={[]} documentCount={0} />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Delete case' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(
    Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Delete case')!,
  );
  await waitFor(() => expect(api.deleteCase).toHaveBeenCalledWith('case-1'));

  await readDocuments('case-1');
  expect(api.listDocuments).toHaveBeenCalledTimes(2);
});
