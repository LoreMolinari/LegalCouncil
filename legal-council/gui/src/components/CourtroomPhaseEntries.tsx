import { useTranslation } from 'react-i18next';
import Markdown from '@/components/Markdown';
import { shortId } from '@/lib/format';
import type { TranscriptEntry } from '@/lib/api';

export default function CourtroomPhaseEntries({
  activePhase,
  phaseGroups,
  latestSpeaker,
  entryName,
}: {
  activePhase: string | null;
  phaseGroups: Map<string, TranscriptEntry[]>;
  latestSpeaker: string | null;
  entryName: (seatId: string) => string;
}) {
  const entries = phaseGroups.get(activePhase ?? '') ?? [];
  return (
    <ol className="space-y-3">
      {entries.map((entry, i) => (
        <PhaseEntryCard
          key={entry.id}
          entry={entry}
          isLatest={i === entries.length - 1 && latestSpeaker === entry.seat}
          entryName={entryName}
        />
      ))}
    </ol>
  );
}

function PhaseEntryCard({
  entry,
  isLatest,
  entryName,
}: {
  entry: TranscriptEntry;
  isLatest: boolean;
  entryName: (seatId: string) => string;
}) {
  return (
    <li
      className={`rounded-md border p-3 ${
        isLatest
          ? 'border-accent-warning/40 bg-accent-warning/5'
          : 'border-dark-border bg-dark-surface'
      }`}
    >
      <EntryHeader entry={entry} isLatest={isLatest} entryName={entryName} />
      <Markdown text={entry.content} className="text-xs text-gray-300" />
    </li>
  );
}

function EntryHeader({
  entry,
  isLatest,
  entryName,
}: {
  entry: TranscriptEntry;
  isLatest: boolean;
  entryName: (seatId: string) => string;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center gap-2 mb-2">
      <span
        className={`text-xs font-semibold ${isLatest ? 'text-accent-warning' : 'text-gray-200'}`}
      >
        {entryName(entry.seat)}
      </span>
      {entry.turn_act && (
        <span className="text-[10px] text-gray-500 font-mono">{entry.turn_act}</span>
      )}
      <span className="text-[10px] text-gray-600 font-mono">{shortId(entry.run_id)}</span>
      {entry.is_ai_generated && (
        <span className="text-[9px] text-gray-500" title="AI-generated">
          ⚡
        </span>
      )}
      {isLatest && (
        <span className="text-[9px] text-accent-warning">● {t('room.detail.latest')}</span>
      )}
    </div>
  );
}
