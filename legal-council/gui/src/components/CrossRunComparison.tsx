import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';
import { api, type RunComparison, type RunResults, type RunView } from '@/lib/api';
import { formatUsd, localeFor, shortId } from '@/lib/format';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { ErrorNotice, EstimateNotice, LoadingText, SimulatedNotice, StatusBadge } from './ui';
import { GitCompare } from 'lucide-react';

interface Props {
  runs: RunView[];
}

function SideSummary({ title, side }: { title: string; side: RunResults }) {
  const { t } = useTranslation();
  const language = useStore((s) => s.language);
  const locale = localeFor(language);
  const labelled = side.outcomes.filter((o) => o.labelled_simulata === true);
  return (
    <section className="legal-card space-y-3" aria-label={title}>
      <h4 className="text-sm font-semibold text-gray-100">{title}</h4>
      <div className="flex items-center gap-2">
        <span className="text-xs text-gray-500">{t('comparison.status')}:</span>
        <StatusBadge status={side.run.status} />
      </div>
      <dl className="grid grid-cols-2 gap-3 text-sm">
        <div>
          <dt className="text-xs text-gray-500">{t('comparison.spend')}</dt>
          <dd className="font-mono text-gray-100">{formatUsd(side.total_spend_usd, locale)}</dd>
        </div>
        <div>
          <dt className="text-xs text-gray-500">{t('comparison.transcript')}</dt>
          <dd className="font-mono text-gray-100">{side.transcript_count}</dd>
        </div>
      </dl>
      <div className="space-y-1.5">
        <h5 className="text-xs font-semibold text-gray-400">{t('comparison.outcomes')}</h5>
        {labelled.length === 0 ? (
          <p className="text-xs text-gray-500">{t('comparison.noOutcomes')}</p>
        ) : (
          <ul className="space-y-1">
            {labelled.map((o) => (
              <li
                key={o.id}
                className="flex items-center justify-between gap-2 text-xs text-gray-300"
              >
                <span className="legal-badge-simulated">{t('results.simulatedBadge')}</span>
                <span>{t(`results.outcome.${o.normalized_outcome}`)}</span>
                <span className="font-mono text-gray-500">
                  {formatUsd(o.total_spend_usd, locale)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

interface RunSelectProps {
  id: string;
  label: string;
  value: string;
  onChange: (id: string) => void;
  runs: RunView[];
}

function RunSelect({ id, label, value, onChange, runs }: RunSelectProps) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-xs text-gray-400">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="legal-input text-sm"
      >
        {runs.map((r) => (
          <option key={r.id} value={r.id}>
            {shortId(r.id)} · {t(`runs.status.${r.status}`)}
          </option>
        ))}
      </select>
    </div>
  );
}

function runIdOr(runs: RunView[], pick: string | null, fallback: string | undefined): string {
  if (pick && runs.some((r) => r.id === pick)) return pick;
  return fallback ?? '';
}

export default function CrossRunComparison({ runs }: Props) {
  const { t } = useTranslation();
  // The user's picks; when there is no pick (or the picked run is gone) the
  // default is derived from the current runs, so runs that arrive later still fill the selects.
  const [leftPick, setLeftId] = useState<string | null>(null);
  const [rightPick, setRightId] = useState<string | null>(null);
  const leftId = runIdOr(runs, leftPick, runs[1]?.id ?? runs[0]?.id);
  const rightId = runIdOr(runs, rightPick, runs[0]?.id);
  const compareAction = useAsyncAction();
  const [comparison, setComparison] = useState<RunComparison | null>(null);

  if (runs.length < 2) {
    return (
      <div className="space-y-3">
        <SimulatedNotice />
        <p className="text-sm text-gray-400">{t('comparison.need2')}</p>
      </div>
    );
  }

  const same = leftId === rightId;

  const compare = () =>
    compareAction.run(async () => {
      setComparison(await api.compareRuns(leftId, rightId));
    });

  return (
    <div className="space-y-5">
      <SimulatedNotice />
      <p className="text-xs text-gray-400">{t('comparison.simulatedNotice')}</p>
      <EstimateNotice />

      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!same) void compare();
        }}
      >
        <RunSelect
          id="cmp-left"
          label={t('comparison.left')}
          value={leftId}
          onChange={setLeftId}
          runs={runs}
        />
        <RunSelect
          id="cmp-right"
          label={t('comparison.right')}
          value={rightId}
          onChange={setRightId}
          runs={runs}
        />
        <button
          type="submit"
          disabled={same || compareAction.busy}
          className="legal-btn-primary gap-2 disabled:opacity-50"
        >
          <GitCompare className="w-4 h-4" aria-hidden="true" />
          {compareAction.busy ? t('comparison.comparing') : t('comparison.compare')}
        </button>
      </form>
      {same && <p className="text-xs text-accent-warning">{t('comparison.sameRun')}</p>}
      {compareAction.busy && <LoadingText label={t('comparison.comparing')} />}
      <ErrorNotice error={compareAction.error} onRetry={() => void compare()} />

      {comparison?.left.run.id === leftId && comparison.right.run.id === rightId && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <SideSummary title={t('comparison.left')} side={comparison.left} />
          <SideSummary title={t('comparison.right')} side={comparison.right} />
        </div>
      )}
    </div>
  );
}
