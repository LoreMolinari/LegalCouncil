import { useTranslation } from 'react-i18next';
import type { RunView } from '@/lib/api';
import RunList from './run/RunList';
import RunDetail from './run/RunDetail';

interface Props {
  runs: RunView[];
  selectedRunId: string | null;
  onSelect: (runId: string) => void;
  onRunsChanged: () => void;
  onOpenResults: (runId: string) => void;
}

export default function RunMonitor({
  runs,
  selectedRunId,
  onSelect,
  onRunsChanged,
  onOpenResults,
}: Props) {
  const { t } = useTranslation();
  const shownRunId = runs.some((run) => run.id === selectedRunId) ? selectedRunId : null;

  return (
    <div className="grid grid-cols-1 xl:grid-cols-5 gap-5">
      <RunList runs={runs} selectedRunId={shownRunId} onSelect={onSelect} />

      <section className="xl:col-span-3" aria-labelledby="run-detail-title">
        <h3 id="run-detail-title" className="sr-only">
          {t('runs.detail.title')}
        </h3>
        {shownRunId ? (
          <RunDetail
            key={shownRunId}
            runId={shownRunId}
            onRunsChanged={onRunsChanged}
            onOpenResults={onOpenResults}
          />
        ) : (
          <p className="text-sm text-gray-500">{t('runs.detail.noRun')}</p>
        )}
      </section>
    </div>
  );
}
