import type { TFunction } from 'i18next';
import { X } from 'lucide-react';
import CourtroomAvatar, { avatarColor } from '@/components/CourtroomAvatar';
import Markdown from '@/components/Markdown';
import type { Seat, TranscriptEntry } from '@/lib/api';

export default function CourtroomFocusedTranscript({
  focusedSeat,
  focusedEntries,
  latestSpeaker,
  phaseLabel,
  entryName,
  onClose,
  t,
}: {
  focusedSeat: Seat;
  focusedEntries: TranscriptEntry[];
  latestSpeaker: string | null;
  phaseLabel: (id: string) => string;
  entryName: (seatId: string) => string;
  onClose: () => void;
  t: TFunction;
}) {
  return (
    <section
      id="room-focused-panel"
      aria-labelledby="room-focused-title"
      className="legal-card p-4 space-y-3"
      style={{ borderColor: avatarColor(focusedSeat.kind) }}
    >
      <FocusHeader
        focusedSeat={focusedSeat}
        latestSpeaker={latestSpeaker}
        focusedEntries={focusedEntries}
        entryName={entryName}
        onClose={onClose}
        t={t}
      />
      {focusedEntries.length === 0 ? (
        <p className="text-xs text-gray-500">{t('room.detail.noActsForSeat')}</p>
      ) : (
        <ol className="space-y-3 max-h-[28rem] overflow-y-auto pr-1">
          {focusedEntries.map((entry) => (
            <FocusEntryCard key={entry.id} entry={entry} phaseLabel={phaseLabel} />
          ))}
        </ol>
      )}
    </section>
  );
}

function FocusHeader({
  focusedSeat,
  latestSpeaker,
  focusedEntries,
  entryName,
  onClose,
  t,
}: {
  focusedSeat: Seat;
  latestSpeaker: string | null;
  focusedEntries: TranscriptEntry[];
  entryName: (seatId: string) => string;
  onClose: () => void;
  t: TFunction;
}) {
  return (
    <div className="flex items-center gap-3">
      <CourtroomAvatar
        kind={focusedSeat.kind}
        label={entryName(focusedSeat.id)}
        size={44}
        active={latestSpeaker === focusedSeat.id}
      />
      <div className="min-w-0">
        <h4 id="room-focused-title" className="text-sm font-semibold text-gray-100">
          {t('room.detail.focusedTitle', { name: entryName(focusedSeat.id) })}
        </h4>
        <p className="text-[11px] text-gray-500">
          {t(`room.detail.kind.${focusedSeat.kind}`)} ·{' '}
          {t('room.detail.actCount', { count: focusedEntries.length })}
        </p>
      </div>
      <button
        type="button"
        onClick={onClose}
        className="ml-auto p-2 rounded-md text-gray-400 hover:text-white hover:bg-dark-elevated"
        aria-label={t('room.detail.closeFocused')}
      >
        <X className="w-4 h-4" aria-hidden="true" />
      </button>
    </div>
  );
}

function FocusEntryCard({
  entry,
  phaseLabel,
}: {
  entry: TranscriptEntry;
  phaseLabel: (id: string) => string;
}) {
  return (
    <li className="rounded-md border border-dark-border bg-dark-surface p-3">
      <div className="flex flex-wrap items-center gap-2 mb-1 text-[10px] text-gray-500">
        <span className="font-medium uppercase tracking-wide">{phaseLabel(entry.phase_id)}</span>
        {entry.turn_act && <span className="font-mono">{entry.turn_act}</span>}
        {entry.is_ai_generated && (
          <span title="AI-generated" aria-label="AI-generated">
            ⚡
          </span>
        )}
      </div>
      <Markdown text={entry.content} className="text-xs text-gray-300" />
    </li>
  );
}
