// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { api, type DocumentView, type ProcedureType } from '@/lib/api';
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

/** A document stored before the server checked sides: a civil side on a penal case. */
const legacy: DocumentView = {
  id: 'legacy-document',
  case_id: 'case-1',
  filename: 'legacy.txt',
  side: 'attore',
  classification: 'claim',
  size_bytes: 64,
  created_at: '2026-10-01T10:00:00Z',
};

const optionValues = (select: HTMLElement) =>
  Array.from((select as HTMLSelectElement).options).map((option) => option.value);

function renderUpload(procedureType: ProcedureType) {
  return render(
    <MemoryRouter>
      <DocumentUpload caseId="case-1" procedureType={procedureType} />
    </MemoryRouter>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.mocked(api.listDocuments).mockResolvedValue([legacy]);
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('document sides by procedure type', () => {
  it('offers only civil sides on a civil case', async () => {
    renderUpload('civil');
    await screen.findByText('legacy.txt');
    expect(optionValues(screen.getByLabelText('Side'))).toEqual(['attore', 'convenuto', 'sistema']);
  });

  it('offers only penal sides on a penal case and starts on a valid one', async () => {
    renderUpload('penal');
    await screen.findByText('legacy.txt');
    const side = screen.getByLabelText('Side') as HTMLSelectElement;
    expect(optionValues(side)).toEqual(['difesa', 'pm', 'parte_civile', 'sistema']);
    expect(side.value).toBe('difesa');
  });

  it('replaces a stored side the case type refuses when editing', async () => {
    renderUpload('penal');
    await screen.findByText('legacy.txt');
    fireEvent.click(screen.getByRole('button', { name: /Change side or classification/ }));
    const form = screen.getByRole('button', { name: 'Save changes' }).closest('form')!;
    const side = within(form).getByLabelText('Side') as HTMLSelectElement;
    expect(optionValues(side)).toEqual(['difesa', 'pm', 'parte_civile', 'sistema']);
    expect(side.value).toBe('difesa');
  });
});
