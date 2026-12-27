import { act } from '@testing-library/react';
import { vi } from 'vitest';
import type { RunStatus, RunView, TranscriptEntry, TranscriptFeed } from '@/lib/api';
import { ApiError } from '@/lib/api-error';

export function run(status: RunStatus): RunView {
  return {
    id: 'run-1',
    case_id: 'case-1',
    procedure_id: 'procedure-1',
    n_runs: 1,
    status,
    created_at: '2025-01-01T00:00:00Z',
    started_at: null,
    completed_at: null,
    cost_estimate_usd: 0,
    cost_cap_usd: 10,
    error_message: null,
    active_in_this_process: false,
    spend_usd: 0,
    seats: [],
  };
}

export async function flush(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

export async function advance(milliseconds: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}

export function entry(sequence: number): TranscriptEntry {
  return {
    id: `sub-1-e${sequence}`,
    run_id: 'sub-1',
    sequence,
    actor: 'judge',
    act_type: 'written',
    content: `Entry ${sequence}`,
    is_ai_generated: true,
    phase_id: 'phase-1',
    turn_act: 'decision',
    timestamp: '2025-01-01T00:00:00Z',
    seat: 'judge',
  };
}

export function feed(
  entries: TranscriptEntry[],
  next_after: number,
  total = entries.length,
): TranscriptFeed {
  return { entries, total, limit: 200, next_after };
}

export function withSeats(value: RunView, ids: string[]): RunView {
  return {
    ...value,
    seats: ids.map((id) => ({ id, kind: 'unknown', optional: false, sub_run_ids: [] })),
  };
}

export function unavailable(): ApiError {
  return new ApiError('unavailable', 0, 'unavailable', 'Unavailable');
}
