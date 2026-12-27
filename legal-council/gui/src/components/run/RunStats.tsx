import { useTranslation } from 'react-i18next';
import type { RunView } from '@/lib/api';
import { formatDateTime, formatUsd } from '@/lib/format';

/** Cost and timing figures for one run. `cap` is the already formatted cost cap. */
export default function RunStats({
  run,
  cap,
  locale,
}: {
  run: RunView;
  cap: string;
  locale: string;
}) {
  const { t } = useTranslation();
  return (
    <dl className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-sm">
      <div>
        <dt className="text-xs text-gray-500">{t('runs.detail.estimate')}</dt>
        <dd className="font-mono text-gray-200">{formatUsd(run.cost_estimate_usd, locale)}</dd>
      </div>
      <div>
        <dt className="text-xs text-gray-500">{t('runs.detail.cap')}</dt>
        <dd className="font-mono text-gray-200">{cap}</dd>
      </div>
      <div>
        <dt className="text-xs text-gray-500">{t('runs.detail.spend')}</dt>
        <dd className="font-mono text-gray-200">{formatUsd(run.spend_usd, locale)}</dd>
      </div>
      <div>
        <dt className="text-xs text-gray-500">{t('runs.detail.completed')}</dt>
        <dd className="text-gray-200">{formatDateTime(run.completed_at, locale)}</dd>
      </div>
    </dl>
  );
}
