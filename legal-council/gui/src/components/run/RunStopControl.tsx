import { useTranslation } from 'react-i18next';
import { Square } from 'lucide-react';
import type { RunView } from '@/lib/api';

interface Props {
  run: RunView;
  stopping: boolean;
  busy: boolean;
  stopPending: boolean;
  onStop: () => Promise<boolean>;
}

/** Stop button for a running run. Only the process that started the run can stop it. */
export default function RunStopControl({ run, stopping, busy, stopPending, onStop }: Props) {
  const { t } = useTranslation();
  const canStop = run.status === 'running' && !stopping;

  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={() => void onStop()}
        disabled={!canStop || !run.active_in_this_process || busy}
        className="legal-btn-danger gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Square className="w-4 h-4 fill-current" aria-hidden="true" />
        {stopping || stopPending ? t('runs.detail.stopping') : t('runs.detail.stop')}
      </button>
      {!run.active_in_this_process && (
        <p className="text-xs text-accent-warning">{t('runs.detail.stopNotHere')}</p>
      )}
    </div>
  );
}
