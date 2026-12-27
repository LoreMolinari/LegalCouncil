import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';
import type { RunView } from '@/lib/api';
import { formatDateTime, formatUsd, localeFor } from '@/lib/format';
import { StatusBadge } from '../ui';

interface Props {
  runs: RunView[];
  selectedRunId: string | null;
  onSelect: (runId: string) => void;
}

/** The case's runs. Selecting one shows its detail in RunDetail. */
export default function RunList({ runs, selectedRunId, onSelect }: Props) {
  const { t } = useTranslation();
  const locale = localeFor(useStore((s) => s.language));

  return (
    <section className="xl:col-span-2 space-y-2" aria-labelledby="runs-list-title">
      <h3 id="runs-list-title" className="text-sm font-semibold text-gray-100">
        {t('runs.list.title')}
      </h3>
      {runs.length === 0 ? (
        <p className="text-xs text-gray-500">{t('runs.list.empty')}</p>
      ) : (
        <ul className="space-y-2">
          {runs.map((run) => {
            const selected = run.id === selectedRunId;
            return (
              <li key={run.id}>
                <button
                  type="button"
                  onClick={() => onSelect(run.id)}
                  aria-pressed={selected}
                  className={`w-full text-left legal-card space-y-1.5 transition-colors ${
                    selected ? 'border-accent-primary/60' : 'hover:border-accent-primary/30'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <StatusBadge status={run.status} />
                    <span className="text-xs text-gray-500 font-mono">
                      {t('runs.list.nRuns', { count: run.n_runs })}
                    </span>
                  </div>
                  <p className="text-xs text-gray-400">
                    {t('runs.list.created')} {formatDateTime(run.created_at, locale)}
                  </p>
                  <p className="text-xs text-gray-400">
                    {t('runs.list.spend')}:{' '}
                    <span className="font-mono">{formatUsd(run.spend_usd, locale)}</span>
                  </p>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
