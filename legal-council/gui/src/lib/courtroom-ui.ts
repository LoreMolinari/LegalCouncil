import type { TFunction } from 'i18next';
import type { Seat, TranscriptEntry } from '@/lib/api';

const SIDE_IDS = new Set(['attore', 'convenuto']);

export function seatName(seat: { id: string; kind: string }, t: TFunction): string {
  if (SIDE_IDS.has(seat.id)) {
    return t(`documents.side.${seat.id}`);
  }
  return seat.kind !== 'unknown' ? t(`room.detail.kind.${seat.kind}`) : seat.id;
}

export function seatRole(seat: { kind: string }, t: TFunction): string {
  return t(`room.detail.kind.${seat.kind}`);
}

export function phaseLabel(phaseId: string, t: TFunction): string {
  return t(`room.phases.${phaseId}`, {
    defaultValue: phaseId.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()),
  });
}

export function entryName(
  seatId: string,
  seats: { id: string; kind: string }[],
  t: TFunction,
): string {
  const seat = seats.find((x) => x.id === seatId);
  return seat ? seatName(seat, t) : seatId;
}

export function resolveActivePhase(
  pinnedPhase: string | null,
  observedPhases: string[],
): { activePhase: string | null; activePhaseIndex: number } {
  const activePhase =
    pinnedPhase && observedPhases.includes(pinnedPhase)
      ? pinnedPhase
      : (observedPhases[observedPhases.length - 1] ?? null);
  const activePhaseIndex = activePhase ? observedPhases.indexOf(activePhase) : -1;
  return { activePhase, activePhaseIndex };
}

export function resolveFocusedSeat(
  seats: Seat[],
  focusedSeatId: string | null,
  entries: TranscriptEntry[],
): { focusedSeat: Seat | null; focusedEntries: TranscriptEntry[] } {
  const focusedSeat = seats.find((s) => s.id === focusedSeatId) ?? null;
  const focusedEntries = focusedSeat ? entries.filter((e) => e.seat === focusedSeat.id) : [];
  return { focusedSeat, focusedEntries };
}
