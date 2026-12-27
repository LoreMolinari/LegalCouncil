import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useStore } from '@/lib/store';
import { isTerminalRunStatus } from '@/lib/api';
import { formatUsd, localeFor } from '@/lib/format';
import { useRunPolling } from '@/hooks/useRunPolling';
import { useRunActions } from '@/hooks/useRunActions';
import { ErrorNotice, EstimateNotice, LoadingText } from '../ui';
import RunStatusBar from './RunStatusBar';
import RunStats from './RunStats';
import RunLaunchPanel from './RunLaunchPanel';
import RunStopControl from './RunStopControl';
import RunOutcome, { RunActionError } from './RunOutcome';
import RunTranscript from './RunTranscript';

interface Props {
  runId: string;
  onRunsChanged: () => void;
  onOpenResults: (runId: string) => void;
}

/** One run: status, cost, launch or stop, outcome and the transcript tail. */
export default function RunDetail({ runId, onRunsChanged, onOpenResults }: Props) {
  const { t } = useTranslation();
  const locale = localeFor(useStore((s) => s.language));
  const { run, loadError, entries, total, lastUpdated } = useRunPolling(runId, {
    onStatusChange: onRunsChanged,
  });
  const terminal = run !== null && isTerminalRunStatus(run.status);
  const { action, launch, stop, stopping } = useRunActions(runId, terminal, onRunsChanged);
  const navigate = useNavigate();

  if (!run) {
    return loadError ? (
      <ErrorNotice error={loadError} />
    ) : (
      <LoadingText label={t('common.loading')} />
    );
  }

  const cap = formatUsd(run.cost_cap_usd, locale);

  return (
    <div className="space-y-4">
      <RunStatusBar
        run={run}
        total={total}
        lastUpdated={lastUpdated}
        stopping={stopping}
        loadError={loadError}
        locale={locale}
      />
      <RunStats run={run} cap={cap} locale={locale} />
      <EstimateNotice />
      <RunControls
        run={run}
        stopping={stopping}
        action={action}
        launch={launch}
        stop={stop}
        cap={cap}
        locale={locale}
      />
      {run.n_runs > 1 && (
        <button
          type="button"
          onClick={() => navigate(`/room/${run.id}`)}
          className="legal-btn-secondary text-xs px-3 py-1.5 gap-1.5"
        >
          {t('room.detail.viewTable')}
        </button>
      )}
      <RunOutcome run={run} cap={cap} onOpenResults={onOpenResults} />
      <RunActionError error={action.error} />
      <RunTranscript entries={entries} total={total} />
    </div>
  );
}

function RunControls({
  run,
  stopping,
  action,
  launch,
  stop,
  cap,
  locale,
}: {
  run: NonNullable<ReturnType<typeof useRunPolling>['run']>;
  stopping: boolean;
  action: ReturnType<typeof useRunActions>['action'];
  launch: ReturnType<typeof useRunActions>['launch'];
  stop: ReturnType<typeof useRunActions>['stop'];
  cap: string;
  locale: string;
}) {
  if (run.status === 'pending') {
    return (
      <RunLaunchPanel
        run={run}
        cap={cap}
        locale={locale}
        busy={action.busy}
        launching={action.pending === 'launch'}
        onLaunch={launch}
      />
    );
  }
  if (run.status !== 'errored' && (run.status === 'running' || stopping)) {
    return (
      <RunStopControl
        run={run}
        stopping={stopping}
        busy={action.busy}
        stopPending={action.pending === 'stop'}
        onStop={stop}
      />
    );
  }
  return null;
}
