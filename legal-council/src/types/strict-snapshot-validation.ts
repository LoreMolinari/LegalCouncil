import type { LoadedRun } from './run-store.js';

export type StrictSnapshotValidator = (
  input: Readonly<{
    mode: 'initial' | 'read';
    view: LoadedRun;
    calls: readonly Record<string, unknown>[];
    costs: readonly Record<string, unknown>[];
    transcripts: readonly Record<string, unknown>[];
    outcomes: readonly Record<string, unknown>[];
  }>,
) => true;
