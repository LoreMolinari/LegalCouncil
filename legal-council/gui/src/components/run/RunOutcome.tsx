import { useTranslation } from 'react-i18next';
import { isBudgetRefusal, type RunView } from '@/lib/api';
import { ErrorNotice } from '../ui';

/** Terminal outcome notices and the link to results. `cap` is the already formatted cost cap. */
export default function RunOutcome({
  run,
  cap,
  onOpenResults,
}: {
  run: RunView;
  cap: string;
  onOpenResults: (runId: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {run.status === 'stopped_at_cap' && (
        <p
          role="status"
          className="text-sm p-3 rounded-lg bg-accent-warning/10 border border-accent-warning/20 text-accent-warning"
        >
          {t('runs.detail.budgetStop', { cap })}
        </p>
      )}
      {run.status === 'stopped' && (
        <p
          role="status"
          className="text-sm p-3 rounded-lg bg-dark-elevated border border-dark-border text-gray-300"
        >
          {t('runs.detail.stoppedNote')}
          {run.error_message && <span className="block mt-1 text-xs">{run.error_message}</span>}
        </p>
      )}
      {run.status === 'errored' && (
        <div
          role="alert"
          className="text-sm p-3 rounded-lg bg-accent-danger/10 border border-accent-danger/20 space-y-1"
        >
          <p className="font-medium text-accent-danger">{t('runs.detail.errorTitle')}</p>
          <p className="text-xs text-gray-300 break-words">
            {run.error_message || t('runs.detail.errorFallback')}
          </p>
        </div>
      )}
      {(run.status === 'completed' ||
        run.status === 'stopped_at_cap' ||
        run.status === 'stopped') && (
        <button type="button" onClick={() => onOpenResults(run.id)} className="legal-btn-secondary">
          {t('runs.detail.viewResults')}
        </button>
      )}
    </>
  );
}

/** The last action's failure: budget refusal as a warning, anything else through ErrorNotice. */
export function RunActionError({ error }: { error: unknown }) {
  const { t } = useTranslation();
  if (error == null) return null;
  return (
    <>
      {isBudgetRefusal(error) && (
        <p
          role="alert"
          className="text-sm p-3 rounded-lg bg-accent-warning/10 border border-accent-warning/20 text-accent-warning"
        >
          {t('runs.detail.budgetBlocked')}
        </p>
      )}
      <ErrorNotice error={error} />
    </>
  );
}
