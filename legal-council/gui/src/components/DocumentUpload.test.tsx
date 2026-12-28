// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { ApiError, api, type DocumentView } from '@/lib/api';
import DocumentUpload from '@/components/DocumentUpload';

const renderInRouter = (ui: React.ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>);

// The API is mocked: these tests drive the component through the same calls the app makes.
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

const contract: DocumentView = {
  id: 'doc-1',
  case_id: 'case-1',
  filename: 'contratto.pdf',
  side: 'attore',
  classification: 'claim',
  size_bytes: 2048,
  created_at: '2026-10-01T10:00:00Z',
};

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.mocked(api.listDocuments).mockResolvedValue([contract]);
  vi.mocked(api.uploadDocumentRaw).mockResolvedValue({ ...contract, warnings: [] });
  vi.mocked(api.deleteDocument).mockResolvedValue(undefined);
});

afterEach(() => cleanup());

describe('DocumentUpload', () => {
  it('lists the case documents from the server', async () => {
    renderInRouter(<DocumentUpload caseId="case-1" procedureType="civil" />);
    expect(await screen.findByText('contratto.pdf')).toBeTruthy();
    expect(api.listDocuments).toHaveBeenCalledWith('case-1');
  });

  it('uploads a chosen file with the side and classification selected', async () => {
    renderInRouter(<DocumentUpload caseId="case-1" procedureType="civil" />);
    await screen.findByText('contratto.pdf');
    const file = new File(['testo'], 'nota.txt', { type: 'text/plain' });
    fireEvent.change(document.getElementById('doc-file') as HTMLInputElement, {
      target: { files: [file] },
    });
    await waitFor(() =>
      expect(api.uploadDocumentRaw).toHaveBeenCalledWith('case-1', file, {
        side: 'attore',
        classification: 'other',
      }),
    );
  });

  it('shows a file the server refused next to its name', async () => {
    vi.mocked(api.uploadDocumentRaw).mockRejectedValueOnce(
      new ApiError('http', 400, 'validation_failed', 'file is empty'),
    );
    renderInRouter(<DocumentUpload caseId="case-1" procedureType="civil" />);
    await screen.findByText('contratto.pdf');
    const file = new File(['x'], 'vuoto.txt', { type: 'text/plain' });
    fireEvent.change(document.getElementById('doc-file') as HTMLInputElement, {
      target: { files: [file] },
    });
    expect(await screen.findByText(/vuoto\.txt/)).toBeTruthy();
    expect(screen.getByText(/file is empty/)).toBeTruthy();
  });

  it('names an uploaded file with text that may be invisible, until the next upload', async () => {
    vi.mocked(api.uploadDocumentRaw).mockResolvedValueOnce({
      ...contract,
      warnings: ['possibly_invisible_text'],
    });
    renderInRouter(<DocumentUpload caseId="case-1" procedureType="civil" />);
    await screen.findByText('contratto.pdf');
    const choose = (name: string) =>
      fireEvent.change(document.getElementById('doc-file') as HTMLInputElement, {
        target: { files: [new File(['x'], name)] },
      });
    choose('bianco.docx');
    const warning = i18n.t('documents.possiblyInvisible', { name: 'bianco.docx' });
    expect((await screen.findByText(warning)).closest('[role="status"]')).toBeTruthy();
    choose('nota.txt');
    await waitFor(() => expect(screen.queryByText(warning)).toBeNull());
  });

  it('removes a document only after the confirmation', async () => {
    renderInRouter(<DocumentUpload caseId="case-1" procedureType="civil" />);
    await screen.findByText('contratto.pdf');
    fireEvent.click(
      screen.getByRole('button', { name: `${i18n.t('documents.remove')}: contratto.pdf` }),
    );
    expect(api.deleteDocument).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.delete') }));
    await waitFor(() => expect(api.deleteDocument).toHaveBeenCalledWith('case-1', 'doc-1'));
  });

  it('locks side and classification once the dossier is finalized', async () => {
    renderInRouter(<DocumentUpload caseId="case-1" procedureType="civil" dossierFinalized />);
    const edit = await screen.findByRole('button', {
      name: `${i18n.t('documents.editButton')}: contratto.pdf`,
    });
    expect(edit.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByText(i18n.t('documents.lockedFinalized'))).toBeTruthy();
  });
});
