import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, Loader2, Square, AlertTriangle } from 'lucide-react';
import type { TFunction } from 'i18next';
import { formatUsd, localeFor, shortId } from '@/lib/format';
import { useStore } from '@/lib/store';
import { ErrorNotice, SimulatedNotice, LoadingText } from '@/components/ui';
import type { CourtroomHookState } from '@/hooks/useCourtroomState';
import type { RunView } from '@/lib/api';

/** Top-level header: renders back-button, title badge, and selector. */
export default function CourtroomHeader({
  run,
  subRunIds,
  selectedSubRun,
  selectSubRun,
  embedded,
  polling,
  canStop,
  stopping,
  stopRequested,
  stopError = null,
  isStale,
  isPending,
  stop,
  t,
}: {
  run: CourtroomHookState['polling']['run'];
  subRunIds: string[];
  selectedSubRun: string | null;
  selectSubRun: (id: string) => void;
  embedded: boolean;
  polling: CourtroomHookState['polling'];
  canStop: boolean;
  stopping: boolean;
  stopRequested: boolean;
  /** The last failed stop request, shown until the next attempt. */
  stopError?: unknown;
  isStale: boolean;
  isPending: boolean;
  stop: () => void;
  t: TFunction;
}) {
  return (
    <div className="space-y-4">
      <HeaderTop
        run={run}
        subRunIds={subRunIds}
        selectedSubRun={selectedSubRun}
        selectSubRun={selectSubRun}
        embedded={embedded}
        t={t}
      />
      <StatusRow
        run={run}
        canStop={canStop}
        stopping={stopping}
        stopRequested={stopRequested}
        stop={stop}
        t={t}
        polling={polling}
        isStale={isStale}
      />
      <ErrorNotice error={stopError} title={t('room.detail.stopFailed')} />
      {isPending && <PendingState t={t} />}
      {!isPending && <PollingError polling={polling} t={t} />}
    </div>
  );
}

function PollingError({ polling, t }: { polling: CourtroomHookState['polling']; t: TFunction }) {
  if (polling.connection !== 'error') return null;
  return (
    <ErrorNotice
      error={
        new Error(
          polling.errorKind === 'auth' ? t('room.detail.authError') : t('room.detail.missingError'),
        )
      }
      title={t('room.detail.errorTitle')}
    />
  );
}

function HeaderTop({
  run,
  subRunIds,
  selectedSubRun,
  selectSubRun,
  embedded,
  t,
}: {
  run: CourtroomHookState['polling']['run'];
  subRunIds: string[];
  selectedSubRun: string | null;
  selectSubRun: (id: string) => void;
  embedded: boolean;
  t: TFunction;
}) {
  if (!run && !embedded) {
    return (
      <div className="space-y-4">
        <BackButton />
        <LoadingText label={t('common.loading')} />
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-start justify-between gap-4">
      {!embedded && <BackButton />}
      <h3 className="text-lg font-semibold text-gray-100">{t('room.detail.title')}</h3>
      <SimulatedNotice className="hidden sm:inline-block" />
      {subRunIds.length > 0 && (
        <SubRunSelector
          subRunIds={subRunIds}
          selected={selectedSubRun}
          onSelect={selectSubRun}
          t={t}
        />
      )}
    </div>
  );
}

function BackButton() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <button
      type="button"
      onClick={() => navigate(-1)}
      className="p-2 rounded-md text-gray-400 hover:text-white hover:bg-dark-elevated"
      aria-label={t('caseDetail.backToCases')}
    >
      <ArrowLeft className="w-5 h-5" aria-hidden="true" />
    </button>
  );
}

function SubRunSelector({
  subRunIds,
  selected,
  onSelect,
  t,
}: {
  subRunIds: string[];
  selected: string | null;
  onSelect: (id: string) => void;
  t: TFunction;
}) {
  return (
    <div className="space-y-1">
      <label htmlFor="subrun-selector" className="text-xs text-gray-400">
        {t('room.detail.subRunSelector')}
      </label>
      <select
        id="subrun-selector"
        value={selected ?? ''}
        onChange={(e) => onSelect(e.target.value)}
        className="legal-input text-xs font-mono max-w-xs"
      >
        {subRunIds.map((sr, index) => (
          <option key={sr} value={sr}>
            {t('room.detail.subRunOption', { idx: index + 1, id: shortId(sr) })}
          </option>
        ))}
      </select>
    </div>
  );
}

function StatusRow({
  run,
  canStop,
  stopping,
  stopRequested,
  stop,
  t,
  polling,
  isStale,
}: {
  run: CourtroomHookState['polling']['run'];
  canStop: boolean;
  stopping: boolean;
  stopRequested: boolean;
  stop: () => void;
  t: TFunction;
  polling: CourtroomHookState['polling'];
  isStale: boolean;
}) {
  const locale = localeFor(useStore((s) => s.language));
  if (!run) return null;
  return (
    <div className="legal-card p-3 flex flex-wrap items-center gap-4 text-sm">
      <span className="text-gray-400">{t('runs.detail.spend')}: </span>
      <span className="text-gray-100">{formatUsd(run.spend_usd, locale)}</span>
      <span className="text-gray-400">{t('runs.detail.cap')}: </span>
      <span className="text-gray-100">{formatUsd(run.cost_cap_usd, locale)}</span>
      <span className="text-gray-100">{t('runs.list.nRuns', { count: run.n_runs })}</span>
      <StopSection
        run={run}
        canStop={canStop}
        stopping={stopping}
        stopRequested={stopRequested}
        stop={stop}
        t={t}
      />
      <ConnectionStatus polling={polling} isStale={isStale} locale={locale} t={t} />
    </div>
  );
}

function StopSection({
  run,
  canStop,
  stopping,
  stopRequested,
  stop,
  t,
}: {
  run: RunView;
  canStop: boolean;
  stopping: boolean;
  stopRequested: boolean;
  stop: () => void;
  t: TFunction;
}) {
  if (run.active_in_this_process && canStop) {
    return (
      <button
        type="button"
        onClick={() => void stop()}
        className="legal-btn-danger gap-1.5 text-xs px-3 py-1.5"
      >
        <Square className="w-3 h-3 fill-current" aria-hidden="true" />
        {t('room.detail.stop')}
      </button>
    );
  }
  if (run.active_in_this_process && (stopRequested || stopping)) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-accent-warning">
        <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
        {stopRequested ? t('room.detail.stopRequested') : t('room.detail.stopping')}
      </span>
    );
  }
  if (!run.active_in_this_process && run.status === 'running') {
    return <span className="text-xs text-accent-warning">{t('room.detail.stopNotHere')}</span>;
  }
  return null;
}

function ConnectionStatus({
  t,
  polling,
  isStale,
  locale,
}: {
  t: TFunction;
  polling: CourtroomHookState['polling'];
  isStale: boolean;
  locale: string;
}) {
  if (isStale)
    return <span className="ml-auto text-xs text-accent-warning">{t('room.detail.stale')}</span>;
  if (polling.connection === 'error')
    return (
      <span className="ml-auto text-xs text-accent-danger">
        <AlertTriangle className="inline w-3 h-3" aria-hidden="true" />{' '}
        {t('room.detail.connectionError')}
      </span>
    );
  return (
    <span className="ml-auto text-xs text-gray-400">
      {polling.lastUpdated &&
        t('runs.detail.lastUpdated', { time: polling.lastUpdated.toLocaleTimeString(locale) })}
    </span>
  );
}

function PendingState({ t }: { t: TFunction }) {
  return (
    <div className="legal-card p-8 text-center">
      <Loader2
        className="w-8 h-8 mx-auto text-accent-warning animate-spin mb-3"
        aria-hidden="true"
      />
      <p className="text-sm text-gray-300">{t('room.detail.waiting')}</p>
      <p className="text-xs text-gray-500 mt-1">{t('room.detail.waitingHint')}</p>
    </div>
  );
}
