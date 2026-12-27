// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import { api, type Outcome, type RunResults } from '@/lib/api';
import { useStore } from '@/lib/store';
import ResultsView from '@/components/ResultsView';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { getResults: vi.fn(), getTranscript: vi.fn(), exportRun: vi.fn(), exportRunPdf: vi.fn() },
  };
});

const labelled: Outcome = {
  id: 'out-1',
  procedure_id: 'civil_ordinary',
  normalized_outcome: 'favourable',
  fatti: 'Fatti simulati',
  diritto: 'Diritto simulato',
  motivazione: 'Motivazione simulata',
  dispositivo: 'Dispositivo simulato',
  penal_part: null,
  total_spend_usd: 0.25,
  labelled_simulata: true,
};

const results: RunResults = {
  run: {
    id: 'run-1',
    case_id: 'case-1',
    procedure_id: 'civil_ordinary',
    n_runs: 1,
    status: 'completed',
    created_at: '2026-10-02T10:00:00Z',
    started_at: null,
    completed_at: '2026-10-02T10:05:00Z',
    cost_estimate_usd: 1,
    cost_cap_usd: 2,
    error_message: null,
    active_in_this_process: false,
    spend_usd: 0.25,
    seats: [],
  },
  outcomes: [labelled, { ...labelled, id: 'out-2', labelled_simulata: false }],
  transcript_count: 4,
  total_spend_usd: 0.25,
};

const renderResults = () =>
  render(
    <MemoryRouter>
      <ResultsView runId="run-1" runStatus="completed" />
    </MemoryRouter>,
  );

beforeEach(async () => {
  useStore.getState().setLanguage('en');
  await i18n.changeLanguage('en');
  vi.mocked(api.getResults).mockResolvedValue(results);
  vi.mocked(api.getTranscript).mockResolvedValue({ entries: [], total: 0, limit: 20, offset: 0 });
  vi.mocked(api.exportRun).mockResolvedValue({ text: '# Esito', contentType: 'text/markdown' });
  vi.mocked(api.exportRunPdf).mockResolvedValue(
    new Blob(['%PDF-1.7'], { type: 'application/pdf' }),
  );
  URL.createObjectURL = vi.fn(() => 'blob:export');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => cleanup());

describe('ResultsView', () => {
  it('shows only outcomes the engine labelled as simulated, and says how many it hid', async () => {
    renderResults();
    expect(await screen.findByText('Fatti simulati')).toBeTruthy();
    expect(screen.getAllByText(i18n.t('results.simulatedBadge'))).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).toContain(i18n.t('results.hidden', { count: 1 }));
  });

  it('downloads the PDF returned by the API', async () => {
    let downloadedName = '';
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloadedName = this.download;
    });
    renderResults();
    fireEvent.click(await screen.findByRole('button', { name: 'PDF' }));
    await waitFor(() => expect(api.exportRunPdf).toHaveBeenCalledWith('run-1', 'en'));
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
    expect(downloadedName).toBe('legal-council-run-run-1-report.pdf');
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob;
    expect(blob.type).toBe('application/pdf');
    click.mockRestore();
  });

  it('exports the run in the chosen format', async () => {
    renderResults();
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('results.exportMd') }));
    await waitFor(() => expect(api.exportRun).toHaveBeenCalledWith('run-1', 'md'));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
  });
});
