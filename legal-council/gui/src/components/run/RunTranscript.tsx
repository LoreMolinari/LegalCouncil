import { useTranslation } from 'react-i18next';
import { Terminal } from 'lucide-react';
import type { TranscriptEntry } from '@/lib/api';

/** Transcript tail: the last entries of the run, numbered by their position in the whole run. */
export default function RunTranscript({
  entries,
  total,
}: {
  entries: TranscriptEntry[];
  total: number;
}) {
  const { t } = useTranslation();
  return (
    <section className="space-y-2" aria-labelledby="transcript-title">
      <h4
        id="transcript-title"
        className="text-xs font-semibold text-gray-400 flex items-center gap-2"
      >
        <Terminal className="w-3.5 h-3.5" aria-hidden="true" />
        {t('runs.detail.transcript')}
      </h4>
      {entries.length === 0 ? (
        <p className="text-xs text-gray-500">{t('runs.detail.transcriptEmpty')}</p>
      ) : (
        <ol
          className="legal-card max-h-72 overflow-y-auto space-y-2 scrollbar-thin"
          aria-label={t('runs.detail.transcript')}
        >
          {entries.map((entry, i) => (
            <EntryItem key={entry.id} entry={entry} index={total - entries.length + i + 1} />
          ))}
        </ol>
      )}
    </section>
  );
}

function EntryItem({ entry, index }: { entry: TranscriptEntry; index: number }) {
  const { t } = useTranslation();
  return (
    <li className="space-y-1 border-b border-dark-border/60 pb-2 last:border-b-0">
      <span className="text-[11px] text-gray-500 font-mono">
        {t('runs.detail.transcriptRaw', { index })}
      </span>
      <p className="text-xs text-gray-300 whitespace-pre-wrap break-words">{entry.content}</p>
    </li>
  );
}
