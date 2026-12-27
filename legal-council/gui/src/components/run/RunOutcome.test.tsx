// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import '@/lib/i18n';
import type { RunView } from '@/lib/api';
import RunOutcome from './RunOutcome';

const REASON = 'Stopped before a provider call that could not be priced.';

function stoppedRun(error_message: string | null): RunView {
  return {
    id: 'run-1',
    case_id: 'case-1',
    procedure_id: 'civil_ordinary',
    n_runs: 1,
    status: 'stopped',
    created_at: '2026-10-02T10:00:00Z',
    started_at: '2026-10-02T10:00:01Z',
    completed_at: '2026-10-02T10:01:00Z',
    cost_estimate_usd: 1,
    cost_cap_usd: 5,
    error_message,
    active_in_this_process: false,
    spend_usd: 0.2,
    seats: [],
  };
}

afterEach(cleanup);

describe('RunOutcome', () => {
  it('shows the stored reason of a stop the user did not request', () => {
    render(<RunOutcome run={stoppedRun(REASON)} cap="$5.00" onOpenResults={() => {}} />);
    expect(screen.getByRole('status').textContent).toContain(REASON);
  });

  it('shows only the stopped note for a stop the user requested', () => {
    render(<RunOutcome run={stoppedRun(null)} cap="$5.00" onOpenResults={() => {}} />);
    expect(screen.getByRole('status').textContent).not.toContain(REASON);
  });
});
