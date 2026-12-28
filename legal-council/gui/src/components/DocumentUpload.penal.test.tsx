// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { api, type DocumentView } from '@/lib/api';
import DocumentUpload from '@/components/DocumentUpload';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      listDocuments: vi.fn(),
      uploadDocumentRaw: vi.fn(),
      updateDocument: vi.fn(),
      deleteDocument: vi.fn(),
    },
  };
});

const prosecution: DocumentView = {
  id: 'penal-document',
  case_id: 'penal-case',
  filename: 'prosecution.txt',
  side: 'pm',
  classification: 'claim',
  size_bytes: 128,
  created_at: '2026-10-01T10:00:00Z',
};

beforeEach(async () => {
  vi.clearAllMocks();
  await i18n.changeLanguage('en');
  vi.mocked(api.listDocuments).mockResolvedValue([prosecution]);
  vi.mocked(api.uploadDocumentRaw).mockResolvedValue({ ...prosecution, warnings: [] });
  vi.mocked(api.updateDocument).mockResolvedValue(prosecution);
});

afterEach(() => cleanup());

describe('criminal document attribution', () => {
  it('displays and preserves the prosecution side when editing classification', async () => {
    render(
      <MemoryRouter>
        <DocumentUpload caseId="penal-case" procedureType="penal" />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/Public prosecutor · Claim/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Change side or classification/ }));
    const form = screen.getByRole('button', { name: 'Save changes' }).closest('form');
    expect(form).not.toBeNull();
    const side = within(form!).getByLabelText('Side') as HTMLSelectElement;
    expect(side.value).toBe('pm');
    fireEvent.change(within(form!).getByLabelText('Classification'), {
      target: { value: 'testimony' },
    });
    fireEvent.click(within(form!).getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(api.updateDocument).toHaveBeenCalledWith('penal-case', 'penal-document', {
        side: 'pm',
        classification: 'testimony',
      }),
    );
  });

  it('uploads a defence document with the selected side', async () => {
    render(
      <MemoryRouter>
        <DocumentUpload caseId="penal-case" procedureType="penal" />
      </MemoryRouter>,
    );
    await screen.findByText('prosecution.txt');
    fireEvent.change(screen.getByLabelText('Side'), { target: { value: 'difesa' } });
    const file = new File(['testo'], 'defence.txt', { type: 'text/plain' });
    fireEvent.change(document.getElementById('doc-file') as HTMLInputElement, {
      target: { files: [file] },
    });
    await waitFor(() =>
      expect(api.uploadDocumentRaw).toHaveBeenCalledWith('penal-case', file, {
        side: 'difesa',
        classification: 'other',
      }),
    );
  });
});
