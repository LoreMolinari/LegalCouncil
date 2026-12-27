import CourtroomAvatar from '@/components/CourtroomAvatar';
import type { TFunction } from 'i18next';
import { seatName, seatRole } from '@/lib/courtroom-ui';
import type { Seat, TranscriptEntry } from '@/lib/api';

export default function SeatButtonsGroup({
  seats,
  latestSpeaker,
  focusedSeatId,
  filteredEntries,
  reducedMotion,
  onClick,
  t,
}: {
  seats: Seat[];
  latestSpeaker: string | null;
  focusedSeatId: string | null;
  filteredEntries: TranscriptEntry[];
  reducedMotion: boolean;
  onClick: (id: string | null) => void;
  t: TFunction;
}) {
  return (
    <div className="flex flex-wrap gap-4 justify-center">
      {seats.map((seat) => (
        <SeatButton
          key={seat.id}
          seat={seat}
          isLatest={latestSpeaker === seat.id}
          isFocused={focusedSeatId === seat.id}
          entryCount={filteredEntries.filter((e) => e.seat === seat.id).length}
          reducedMotion={reducedMotion}
          onClick={() => onClick(focusedSeatId === seat.id ? null : seat.id)}
          t={t}
        />
      ))}
    </div>
  );
}

function SeatButton({
  seat,
  isLatest,
  isFocused,
  entryCount,
  reducedMotion,
  onClick,
  t,
}: {
  seat: Seat;
  isLatest: boolean;
  isFocused: boolean;
  entryCount: number;
  reducedMotion: boolean;
  onClick: () => void;
  t: TFunction;
}) {
  const motion = reducedMotion ? '' : 'transition-colors';
  const classes = [
    'w-40 flex flex-col items-center gap-2 p-3 rounded-xl border text-center focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary',
    motion,
    isFocused
      ? 'bg-dark-elevated border-accent-primary'
      : isLatest
        ? 'bg-accent-warning/10 border-accent-warning/40 hover:bg-accent-warning/15'
        : 'bg-dark-surface border-dark-border hover:bg-dark-elevated',
  ].join(' ');

  return (
    <button type="button" onClick={onClick} aria-pressed={isFocused} className={classes}>
      <CourtroomAvatar kind={seat.kind} size={72} active={isLatest} />
      <span className="text-sm font-semibold text-gray-100">{seatName(seat, t)}</span>
      <span className="text-[11px] text-gray-400">{seatRole(seat, t)}</span>
      <span className="text-[10px] text-gray-500">
        {t('room.detail.actCount', { count: entryCount })}
      </span>
      {isLatest && (
        <span className="text-[10px] font-medium text-accent-warning">
          {t('room.detail.latestSpeaker')}
        </span>
      )}
    </button>
  );
}
