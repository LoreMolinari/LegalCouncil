import { useTranslation } from 'react-i18next';
import { Terminal } from 'lucide-react';
import { shortId } from '@/lib/format';
import Markdown from '@/components/Markdown';
import type { TranscriptEntry } from '@/lib/api';

export default function CourtroomTranscript({
  filteredEntries,
  latestSpeaker,
  entryName,
}: {
  filteredEntries: TranscriptEntry[];
  latestSpeaker: string | null;
  entryName: (seatId: string) => string;
}) {
  return (
    <div className="legal-card p-4 space-y-3">
      <TranscriptTitle />
      <TranscriptList
        entries={filteredEntries}
        latestSpeaker={latestSpeaker}
        entryName={entryName}
      />
      <LiveAnnouncement entries={filteredEntries} entryName={entryName} />
    </div>
  );
}

function TranscriptTitle() {
  const { t } = useTranslation();
  return (
    <h4 className="text-xs font-semibold text-gray-400 flex items-center gap-2">
      <Terminal className="w-3.5 h-3.5" aria-hidden="true" />
      {t('room.detail.accessibleTranscript')}
    </h4>
  );
}

function TranscriptList({
  entries,
  latestSpeaker,
  entryName,
}: {
  entries: TranscriptEntry[];
  latestSpeaker: string | null;
  entryName: (seatId: string) => string;
}) {
  const { t } = useTranslation();
  return (
    <div
      className="max-h-96 overflow-y-auto space-y-2"
      role="log"
      aria-label={t('room.detail.accessibleTranscript')}
      aria-live="polite"
      aria-relevant="additions"
    >
      {entries.length === 0 ? (
        <p className="text-xs text-gray-500">{t('room.detail.noActs')}</p>
      ) : (
        entries.map((entry) => (
          <TranscriptEntryRow
            key={entry.id}
            entry={entry}
            isLatest={latestSpeaker === entry.seat}
            entryName={entryName}
          />
        ))
      )}
    </div>
  );
}

function TranscriptEntryRow({
  entry,
  isLatest,
  entryName,
}: {
  entry: TranscriptEntry;
  isLatest: boolean;
  entryName: (seatId: string) => string;
}) {
  return (
    <div
      className={`p-2 rounded border ${
        isLatest ? 'border-accent-warning/40 bg-accent-warning/5' : 'border-dark-border/60'
      }`}
    >
      <div className="flex items-center gap-2 text-[10px] text-gray-500 mb-1">
        <span>{shortId(entry.run_id)}</span>
        <span>·</span>
        <span className="font-medium">{entryName(entry.seat)}</span>
        {entry.is_ai_generated && <span title="AI-generated">⚡</span>}
      </div>
      <Markdown text={entry.content} className="text-xs text-gray-300" />
    </div>
  );
}

function LiveAnnouncement({
  entries,
  entryName,
}: {
  entries: TranscriptEntry[];
  entryName: (seatId: string) => string;
}) {
  const { t } = useTranslation();
  const latestSpeaker = entries.length > 0 ? entries[entries.length - 1].seat : null;
  if (entries.length === 0) return null;
  return (
    <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {t('room.detail.liveAnnouncement', {
        count: entries.length,
        latestSpeaker: latestSpeaker ? entryName(latestSpeaker) : t('room.detail.unknownActor'),
      })}
    </span>
  );
}
