// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import '@/lib/i18n';
import { ApiError, api } from '@/lib/api';
import CasesPage from '@/pages/CasesPage';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { listCases: vi.fn(async () => []), createCase: vi.fn() },
  };
});

beforeEach(() => {
  vi.mocked(api.createCase).mockReset();
});
afterEach(() => cleanup());

/** Opens the create form, enters a start date (the submit button needs one) and submits. */
async function submitWithError(error: unknown) {
  vi.mocked(api.createCase).mockRejectedValueOnce(error);
  render(
    <MemoryRouter>
      <CasesPage />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /new case|nuova pratica/i }));
  const start = document.getElementById('case-start') as HTMLInputElement;
  fireEvent.change(start, { target: { value: '2026-01-15' } });
  fireEvent.click(screen.getByRole('button', { name: /create case|crea pratica/i }));
  await waitFor(() => expect(api.createCase).toHaveBeenCalledTimes(1));
}

describe('CasesPage field errors', () => {
  it('links the procedure select to its error text', async () => {
    await submitWithError(
      new ApiError(
        'http',
        400,
        'validation_failed',
        'procedure_type is not allowed',
        'procedure_type',
      ),
    );
    const select = document.getElementById('case-procedure') as HTMLSelectElement;
    expect(select.getAttribute('aria-invalid')).toBe('true');
    const describedBy = select.getAttribute('aria-describedby');
    expect(describedBy).toBe('case-procedure-error');
    expect(document.getElementById(describedBy as string)?.textContent).toContain(
      'procedure_type is not allowed',
    );
  });

  it('links the role select to its error text when the message names the field', async () => {
    await submitWithError(new ApiError('http', 400, 'validation_failed', 'role is not allowed'));
    const select = document.getElementById('case-role') as HTMLSelectElement;
    expect(select.getAttribute('aria-invalid')).toBe('true');
    const describedBy = select.getAttribute('aria-describedby');
    expect(describedBy).toBe('case-role-error');
    expect(document.getElementById(describedBy as string)?.textContent).toContain(
      'role is not allowed',
    );
  });

  it('leaves selects without an error free of describedby and invalid state', async () => {
    await submitWithError(
      new ApiError(
        'http',
        400,
        'validation_failed',
        'procedure_type is not allowed',
        'procedure_type',
      ),
    );
    const role = document.getElementById('case-role') as HTMLSelectElement;
    expect(role.hasAttribute('aria-describedby')).toBe(false);
    expect(role.getAttribute('aria-invalid')).toBe('false');
  });
});

describe('CasesPage roles by procedure type', () => {
  const optionValues = (select: HTMLSelectElement) =>
    Array.from(select.options).map((option) => option.value);

  async function openForm() {
    render(
      <MemoryRouter>
        <CasesPage />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /new case|nuova pratica/i }));
    return {
      procedure: document.getElementById('case-procedure') as HTMLSelectElement,
      role: document.getElementById('case-role') as HTMLSelectElement,
    };
  }

  it('offers only the roles of the selected procedure type', async () => {
    const { procedure, role } = await openForm();
    expect(optionValues(role)).toEqual(['attore', 'attore_civile', 'resistente']);
    fireEvent.change(procedure, { target: { value: 'penal' } });
    expect(optionValues(role)).toEqual(['difesa', 'pubblico_accusato', 'parte_civile']);
  });

  it('replaces a role the new procedure type refuses and submits a valid pair', async () => {
    vi.mocked(api.createCase).mockRejectedValueOnce(new Error('stop here'));
    const { procedure, role } = await openForm();
    fireEvent.change(role, { target: { value: 'resistente' } });
    fireEvent.change(procedure, { target: { value: 'penal' } });
    expect(role.value).toBe('difesa');
    fireEvent.change(document.getElementById('case-start') as HTMLInputElement, {
      target: { value: '2026-01-15' },
    });
    fireEvent.click(screen.getByRole('button', { name: /create case|crea pratica/i }));
    await waitFor(() =>
      expect(api.createCase).toHaveBeenCalledWith(
        expect.objectContaining({ procedure_type: 'penal', role: 'difesa' }),
      ),
    );
  });
});
