import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { Seat, TranscriptEntry } from '@/lib/api';
import CourtroomFocusedTranscript from './CourtroomFocusedTranscript';
import SeatButtonsGroup from './SeatButtonsGroup';

export default function CourtroomTable({
  visibleSeats,
  latestSpeaker,
  filteredEntries,
  focusedSeatId,
  focusedSeat,
  focusedEntries,
  reducedMotion,
  phaseLabel,
  entryName,
  onSeatClick,
  onCloseFocused,
}: {
  visibleSeats: Seat[];
  latestSpeaker: string | null;
  filteredEntries: TranscriptEntry[];
  focusedSeatId: string | null;
  focusedSeat: Seat | null;
  focusedEntries: TranscriptEntry[];
  reducedMotion: boolean;
  phaseLabel: (id: string) => string;
  entryName: (seatId: string) => string;
  onSeatClick: (id: string | null) => void;
  onCloseFocused: () => void;
}) {
  const { t } = useTranslation();
  const judgeSeats = visibleSeats.filter((s) => s.kind === 'judge');
  const nonJudgeSeats = visibleSeats.filter((s) => s.kind !== 'judge');

  return (
    <div className="space-y-4">
      <SeatsCard
        judgeSeats={judgeSeats}
        nonJudgeSeats={nonJudgeSeats}
        visibleSeats={visibleSeats}
        latestSpeaker={latestSpeaker}
        filteredEntries={filteredEntries}
        focusedSeatId={focusedSeatId}
        reducedMotion={reducedMotion}
        onClick={onSeatClick}
        t={t}
      />
      {focusedSeat && (
        <CourtroomFocusedTranscript
          focusedSeat={focusedSeat}
          focusedEntries={focusedEntries}
          latestSpeaker={latestSpeaker}
          phaseLabel={phaseLabel}
          entryName={entryName}
          onClose={onCloseFocused}
          t={t}
        />
      )}
    </div>
  );
}

function SeatsCard({
  judgeSeats,
  nonJudgeSeats,
  visibleSeats,
  latestSpeaker,
  filteredEntries,
  focusedSeatId,
  reducedMotion,
  onClick,
  t,
}: {
  judgeSeats: Seat[];
  nonJudgeSeats: Seat[];
  visibleSeats: Seat[];
  latestSpeaker: string | null;
  filteredEntries: TranscriptEntry[];
  focusedSeatId: string | null;
  reducedMotion: boolean;
  onClick: (id: string | null) => void;
  t: TFunction;
}) {
  return (
    <div className="legal-card p-4 space-y-6">
      {judgeSeats.length > 0 && (
        <SeatSection
          id="room-judges"
          label={t('room.detail.judges')}
          seats={judgeSeats}
          latestSpeaker={latestSpeaker}
          focusedSeatId={focusedSeatId}
          filteredEntries={filteredEntries}
          reducedMotion={reducedMotion}
          onClick={onClick}
          t={t}
        />
      )}
      {nonJudgeSeats.length > 0 && (
        <SeatSection
          id="room-participants"
          label={t('room.detail.participants')}
          seats={nonJudgeSeats}
          latestSpeaker={latestSpeaker}
          focusedSeatId={focusedSeatId}
          filteredEntries={filteredEntries}
          reducedMotion={reducedMotion}
          onClick={onClick}
          t={t}
        />
      )}
      {visibleSeats.length === 0 && (
        <div className="text-center py-8 text-gray-500">{t('room.detail.noSeats')}</div>
      )}
      {visibleSeats.length > 0 && !focusedSeatId && (
        <p className="text-center text-[11px] text-gray-500">{t('room.detail.clickHint')}</p>
      )}
    </div>
  );
}

function SeatSection({
  id,
  label,
  ...group
}: ComponentProps<typeof SeatButtonsGroup> & {
  id: string;
  label: string;
}) {
  if (group.seats.length === 0) return null;
  return (
    <section aria-labelledby={id}>
      <h4 id={id} className="text-xs font-semibold text-gray-400 mb-3">
        {label}
      </h4>
      <SeatButtonsGroup {...group} />
    </section>
  );
}
