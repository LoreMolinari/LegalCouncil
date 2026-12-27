// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { api, type Case, type RunView } from '@/lib/api';
import CaseDetailPage from '@/pages/CaseDetailPage';

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      getCase: vi.fn(),
      listRuns: vi.fn(),
      listDocuments: vi.fn(),
      listProcedures: vi.fn(),
      getSettings: vi.fn(),
      getRun: vi.fn(),
      getTranscriptSince: vi.fn(),
    },
  };
});

function caseRow(id: string): Case {
  return {
    id,
    name: `Case ${id}`,
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2026-01-15',
    dossier_finalized: true,
    created_at: '2026-01-15T10:00:00Z',
    updated_at: '2026-01-15T10:00:00Z',
  };
}

const runB: RunView = {
  id: 'run-b',
  case_id: 'case-b',
  procedure_id: 'civil_ordinary',
  n_runs: 1,
  status: 'pending',
  created_at: '2026-10-02T10:00:00Z',
  started_at: null,
  completed_at: null,
  cost_estimate_usd: 1,
  cost_cap_usd: 2,
  error_message: null,
  active_in_this_process: true,
  spend_usd: 0,
  seats: [],
};

function GoToCaseA() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate('/cases/case-a?tab=simulation')}>
      go to A
    </button>
  );
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.mocked(api.getCase).mockImplementation(async (id: string) => caseRow(id));
  vi.mocked(api.listRuns).mockImplementation(async (id: string) => (id === 'case-b' ? [runB] : []));
  vi.mocked(api.listDocuments).mockResolvedValue([]);
  vi.mocked(api.listProcedures).mockResolvedValue([]);
  vi.mocked(api.getSettings).mockReturnValue(new Promise(() => {}));
  vi.mocked(api.getRun).mockResolvedValue(runB);
  vi.mocked(api.getTranscriptSince).mockResolvedValue({
    entries: [],
    total: 0,
    limit: 200,
    next_after: 0,
  });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('CaseDetailPage run selection', () => {
  it("does not show the previous case's selected run after navigating to another case", async () => {
    render(
      <MemoryRouter initialEntries={['/cases/case-b?tab=simulation']}>
        <GoToCaseA />
        <Routes>
          <Route path="/cases/:id" element={<CaseDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const runButton = await screen.findByRole('button', { pressed: true });
    fireEvent.click(runButton);
    expect(await screen.findByRole('button', { name: i18n.t('runs.detail.launch') })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'go to A' }));

    expect(await screen.findByText(i18n.t('runs.list.empty'))).toBeTruthy();
    expect(screen.getByText(i18n.t('runs.detail.noRun'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: i18n.t('runs.detail.launch') })).toBeNull();
  });
});
