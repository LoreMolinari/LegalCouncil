import { useEffect, useMemo, useState } from 'react';
import { useRunPolling } from '@/hooks/useRunPolling';
import { resolveActivePhase, resolveFocusedSeat } from '@/lib/courtroom-ui';
import { type Seat, type TranscriptEntry, type RunView } from '@/lib/api';
import { useCourtroomActions } from './useCourtroomActions';

function getSubRunIds(parentId: string, nRuns: number): string[] {
  return Array.from({ length: nRuns }, (_, i) => `${parentId}-${i + 1}`);
}

function getVisibleSeats(seats: Seat[], selectedSubRun: string): Seat[] {
  return seats.filter((s) => s.optional === false || s.sub_run_ids.includes(selectedSubRun));
}

function getLatestSpeaker(entries: TranscriptEntry[]): string | null {
  if (entries.length === 0) return null;
  return entries[entries.length - 1].seat;
}

function groupByPhase(entries: TranscriptEntry[]): Map<string, TranscriptEntry[]> {
  const groups = new Map<string, TranscriptEntry[]>();
  for (const entry of entries) {
    const existing = groups.get(entry.phase_id) ?? [];
    existing.push(entry);
    groups.set(entry.phase_id, existing);
  }
  return groups;
}

function getVisiblePhases(entries: TranscriptEntry[]): string[] {
  const seen = new Set<string>();
  const phases: string[] = [];
  for (const entry of entries) {
    if (entry.phase_id === 'camera_di_consiglio') continue;
    if (seen.has(entry.phase_id)) continue;
    seen.add(entry.phase_id);
    phases.push(entry.phase_id);
  }
  return phases;
}

export interface CourtroomHookState {
  run: RunView | null;
  polling: ReturnType<typeof useRunPolling>;
  selectedSubRun: string | null;
  phaseGroups: Map<string, TranscriptEntry[]>;
  observedPhases: string[];
  activePhase: string | null;
  activePhaseIndex: number;
  latestSpeaker: string | null;
  visibleSeats: Seat[];
  focusedSeatId: string | null;
  focusedSeat: Seat | null;
  focusedEntries: TranscriptEntry[];
  canStop: boolean;
  stopping: boolean;
  stopRequested: boolean;
  /** The last failed stop request, cleared by the next attempt. */
  stopError: unknown;
  isStale: boolean;
  isPending: boolean;
  reducedMotion: boolean;
  subRunIds: string[];
}

export function useCourtroomState(runId: string): CourtroomHookState & {
  selectSubRun: (id: string | null) => void;
  setPinnedPhase: (phase: string | null) => void;
  setFocusedSeatId: (id: string | null) => void;
  stop: () => void;
} {
  const polling = useRunPolling(runId);
  const { run, entriesBySubRun, seats } = polling;

  const [pinnedPhase, setPinnedPhase] = useState<string | null>(null);
  const [focusedSeatId, setFocusedSeatId] = useState<string | null>(null);
  const { selectedSubRun, setSelectedSubRun, subRunIds } = useSubRunSelection(run);
  // Compute base canStop before the hook, then update after
  const canStopBase = !!(run?.active_in_this_process && run?.status === 'running');
  const { stopping, stopRequested, stopError, stop } = useCourtroomActions(runId, canStopBase, run);
  const canStop = canStopBase && !stopping;
  const filteredEntries = selectedSubRun ? (entriesBySubRun[selectedSubRun] ?? []) : [];
  const visibleSeats = run ? getVisibleSeats(seats, selectedSubRun ?? '') : [];
  const phaseGroups = groupByPhase(filteredEntries);
  const observedPhases = getVisiblePhases(filteredEntries);
  const latestSpeaker = getLatestSpeaker(filteredEntries);
  const isStale = polling.connection === 'stale' || polling.connection === 'disconnected';
  const isPending = run?.status === 'pending';
  const reducedMotion = useReducedMotion();
  const { activePhase, activePhaseIndex } = resolveActivePhase(pinnedPhase, observedPhases);
  const { focusedSeat, focusedEntries } = resolveFocusedSeat(
    visibleSeats,
    focusedSeatId,
    filteredEntries,
  );
  return {
    run,
    polling,
    selectedSubRun,
    phaseGroups,
    observedPhases,
    activePhase,
    activePhaseIndex,
    latestSpeaker,
    visibleSeats,
    focusedSeatId,
    focusedSeat,
    focusedEntries,
    canStop,
    stopping,
    stopRequested,
    stopError,
    isStale,
    isPending,
    reducedMotion,
    subRunIds,
    selectSubRun: setSelectedSubRun,
    setPinnedPhase,
    setFocusedSeatId,
    stop,
  };
}

function useSubRunSelection(run: RunView | null) {
  const [selectedSubRun, setSelectedSubRun] = useState<string | null>(null);
  const subRunIds = useMemo(() => (run ? getSubRunIds(run.id, run.n_runs) : []), [run]);
  useEffect(() => {
    if (!selectedSubRun && subRunIds.length > 0) {
      setSelectedSubRun(subRunIds[0]);
    }
  }, [subRunIds, selectedSubRun]);
  return { selectedSubRun, setSelectedSubRun, subRunIds };
}

function useReducedMotion(): boolean {
  const [reducedMotion, setReducedMotion] = useState(
    () =>
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const handler = (event: MediaQueryListEvent) => setReducedMotion(event.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);
  return reducedMotion;
}
