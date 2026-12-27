import { useTranslation } from 'react-i18next';
import { isTerminalRunStatus, type RunView } from '@/lib/api';
import { ErrorNotice, LoadingText, StatusBadge } from '../ui';

interface Props {
  run: RunView;
  total: number;
  lastUpdated: Date | null;
  stopping: boolean;
  loadError: unknown;
  locale: string;
}

/** Status and progress: polite live region. The engine reports no percentage. */
export default function RunStatusBar({
  run,
  total,
  lastUpdated,
  stopping,
  loadError,
  locale,
}: Props) {
  const { t } = useTranslation();
  const terminal = isTerminalRunStatus(run.status);
  const pollProblem = loadError !== null;

  return (
    <>
      <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-3">
        <StatusBadge status={run.status} stopping={stopping} />
        <span className="text-xs text-gray-400">{t('runs.detail.entries', { count: total })}</span>
        {lastUpdated && (
          <span className="text-xs text-gray-500">
            {t('runs.detail.lastUpdated', { time: lastUpdated.toLocaleTimeString(locale) })}
          </span>
        )}
      </div>
      {run.status === 'running' && <LoadingText label={t('runs.detail.running')} />}
      {pollProblem && !terminal && <ErrorNotice error={loadError} />}
    </>
  );
}
