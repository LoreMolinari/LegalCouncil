// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import '@/lib/i18n';
import type { RunView } from '@/lib/api';
import { ConfirmDialog } from '@/components/ui';
import RunMonitor from '@/components/RunMonitor';
import { TABS } from '@/pages/case/CaseTabs';
import CasesPage from '@/pages/CasesPage';
import CaseDetailPage from '@/pages/CaseDetailPage';
import SettingsPage from '@/pages/Settings';
import { resetSharedReads } from '@/lib/shared-reads';

// The API is mocked: these tests check the UI, not the server.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      listCases: vi.fn(async () => []),
      getCase: vi.fn(async () => ({
        id: 'case-1',
        procedure_type: 'civil',
        role: 'attore',
        proceeding_start_date: '2026-01-01',
        dossier_finalized: false,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      })),
      listRuns: vi.fn(async () => []),
      listDocuments: vi.fn(async () => []),
      getRun: vi.fn(async () => runningRun),
      getTranscript: vi.fn(async () => ({ entries: [], total: 0, limit: 200, offset: 0 })),
      getTranscriptSince: vi.fn(async () => ({ entries: [], total: 0, limit: 200, next_after: 0 })),
      launchRun: vi.fn(),
      stopRun: vi.fn(),
    },
  };
});

const runningRun: RunView = {
  id: 'run-1',
  case_id: 'case-1',
  procedure_id: 'civil-v1',
  n_runs: 2,
  status: 'running',
  created_at: '2026-10-14T08:55:00Z',
  started_at: '2026-10-14T09:00:00Z',
  completed_at: null,
  cost_estimate_usd: 1.5,
  cost_cap_usd: 3,
  error_message: null,
  active_in_this_process: true,
  spend_usd: 0.42,
  seats: [],
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetSharedReads();
});

/** Focusable controls in document order (the order Tab follows when no tabindex is set). */
function focusable(root: ParentNode): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>('input, select, textarea, button, a[href]'),
  ).filter(
    (el) =>
      !el.hasAttribute('disabled') &&
      el.getAttribute('tabindex') !== '-1' &&
      el.getAttribute('type') !== 'hidden',
  );
}

/** Accessible name for a form control: a <label>, aria-label or aria-labelledby. */
function hasAccessibleName(el: HTMLElement): boolean {
  if (el.getAttribute('aria-label')?.trim()) return true;
  const labelledBy = el.getAttribute('aria-labelledby');
  if (
    labelledBy &&
    labelledBy.split(' ').some((id) => document.getElementById(id)?.textContent?.trim())
  )
    return true;
  const labels = (el as HTMLInputElement).labels;
  return labels !== null && labels !== undefined && labels.length > 0;
}

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open dialog
      </button>
      <ConfirmDialog
        open={open}
        title="Delete this case?"
        onCancel={() => setOpen(false)}
        onConfirm={() => setOpen(false)}
        confirmLabel="Delete case"
      >
        <p>This cannot be undone.</p>
      </ConfirmDialog>
    </>
  );
}

vi.mock('@/components/DocumentUpload', () => ({ default: () => null }));
vi.mock('@/components/DossierEditor', () => ({ default: () => null }));
vi.mock('@/components/RunSetup', () => ({ default: () => null }));
vi.mock('@/components/ResultsView', () => ({ default: () => null }));
vi.mock('@/components/CrossRunComparison', () => ({ default: () => null }));
vi.mock('@/components/InsightsPanel', () => ({ default: () => null }));

describe('case tabs', () => {
  it('points every tab at an existing tabpanel while only the active panel is exposed', async () => {
    render(
      <MemoryRouter initialEntries={['/cases/case-1']}>
        <Routes>
          <Route path="/cases/:id" element={<CaseDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByRole('tablist');
    for (const tab of screen.getAllByRole('tab')) {
      const panelId = tab.getAttribute('aria-controls');
      expect(panelId).not.toBeNull();
      expect(document.getElementById(panelId as string)?.getAttribute('role')).toBe('tabpanel');
    }
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    expect(document.querySelectorAll('[role="tabpanel"]').length).toBe(TABS.length);
  });
});

describe('dialogs', () => {
  it('start focus on Cancel, close on Escape and return focus to the trigger', async () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open dialog' });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog');
    const cancel = within(dialog).getByRole('button', { name: /cancel|annulla/i });
    await waitFor(() => expect(document.activeElement).toBe(cancel));

    fireEvent.keyDown(document.activeElement ?? dialog, { key: 'Escape', code: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });
});

describe('live regions', () => {
  it('announce run status and progress politely', async () => {
    render(
      <MemoryRouter>
        <RunMonitor
          runs={[runningRun]}
          selectedRunId="run-1"
          onSelect={() => {}}
          onRunsChanged={() => {}}
          onOpenResults={() => {}}
        />
      </MemoryRouter>,
    );
    // The status region shows the run status and the transcript count.
    const region = await waitFor(() => {
      const found = screen
        .getAllByRole('status')
        .find((el) => /In esecuzione|Running/.test(el.textContent ?? ''));
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(region.getAttribute('aria-live')).toBe('polite');

    // Every role=status region in this view is polite.
    for (const el of Array.from(document.querySelectorAll('[role="status"]'))) {
      expect(el.getAttribute('aria-live')).toBe('polite');
    }
  });
});

describe('keyboard order', () => {
  it('reaches the create-case fields in a sensible order, then the buttons', async () => {
    render(
      <MemoryRouter>
        <CasesPage />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /new case|nuova pratica/i }));
    const form = (
      await screen.findByRole('heading', { name: /create a new case|crea una nuova pratica/i })
    ).closest('form');
    expect(form).not.toBeNull();

    const ids = focusable(form as HTMLFormElement).map((el) => el.id || el.tagName.toLowerCase());
    // The submit button is disabled until a start date is entered, so only Cancel is in the tab order.
    expect(ids).toEqual(['case-name', 'case-procedure', 'case-role', 'case-start', 'button']);
    const submit = within(form as HTMLFormElement).getByRole('button', {
      name: /create case|crea pratica/i,
    });
    expect(submit.hasAttribute('disabled')).toBe(true);
    // Nothing uses a positive tabindex, which would reorder Tab.
    expect(
      Array.from(document.querySelectorAll('[tabindex]')).every(
        (el) => Number(el.getAttribute('tabindex')) <= 0,
      ),
    ).toBe(true);
  });
});

describe('form labels', () => {
  it('gives every field in the create-case form an accessible name', async () => {
    render(
      <MemoryRouter>
        <CasesPage />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /new case|nuova pratica/i }));
    const form = (
      await screen.findByRole('heading', { name: /create a new case|crea una nuova pratica/i })
    ).closest('form');
    const fields = Array.from(form?.querySelectorAll<HTMLElement>('input, select, textarea') ?? []);
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) {
      expect(hasAccessibleName(field), field.id).toBe(true);
    }
  });

  it('gives every field on the settings page an accessible name', async () => {
    render(
      <MemoryRouter>
        <SettingsPage />
      </MemoryRouter>,
    );
    const fields = Array.from(document.querySelectorAll<HTMLElement>('input, select, textarea'));
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) {
      expect(hasAccessibleName(field), field.id || field.tagName).toBe(true);
    }
  });
});
