import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';
import type { CostEstimate as Estimate } from '@/lib/api';
import { formatUsd, localeFor } from '@/lib/format';
import { DollarSign } from 'lucide-react';
import { EstimateNotice } from './ui';

function EstimateBreakdown({
  breakdown,
  locale,
}: {
  breakdown: Estimate['breakdown'];
  locale: string;
}) {
  const { t } = useTranslation();
  if (breakdown.length === 0) return null;
  return (
    <div className="space-y-1">
      <h5 className="text-xs font-semibold text-gray-400">{t('runs.estimate.breakdown')}</h5>
      <dl className="space-y-1 text-xs">
        {breakdown.map((row) => (
          <div key={row.role} className="flex justify-between gap-3">
            <dt className="text-gray-500 font-mono">{row.role}</dt>
            <dd className="text-gray-300 text-right">
              {t('runs.estimate.breakdownRow', {
                turns: row.turns,
                cost: formatUsd(row.cost_usd, locale),
              })}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export default function CostEstimate({ estimate }: { estimate: Estimate }) {
  const { t } = useTranslation();
  const language = useStore((s) => s.language);
  const locale = localeFor(language);
  const breakdown = Array.isArray(estimate.breakdown) ? estimate.breakdown : [];

  return (
    <section className="legal-card space-y-3" aria-labelledby="estimate-title" aria-live="polite">
      <h4
        id="estimate-title"
        className="text-sm font-semibold text-gray-100 flex items-center gap-2"
      >
        <DollarSign className="w-4 h-4 text-accent-success" aria-hidden="true" />
        {t('runs.estimate.title')}
      </h4>
      <dl className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
        <div>
          <dt className="text-xs text-gray-500">{t('runs.estimate.total')}</dt>
          <dd className="font-mono font-semibold text-gray-100">
            {formatUsd(estimate.cost_estimate_usd, locale)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-gray-500">{t('runs.estimate.perRun')}</dt>
          <dd className="font-mono text-gray-200">
            {formatUsd(estimate.cost_per_run_usd, locale)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-gray-500">{t('runs.estimate.suggestedCap')}</dt>
          <dd className="font-mono text-gray-200">
            {formatUsd(estimate.suggested_cap_usd, locale)}
          </dd>
        </div>
      </dl>
      <p className="text-xs text-gray-400">
        {estimate.priced_model
          ? t('runs.estimate.pricedFor', { model: estimate.priced_model })
          : t('runs.estimate.noModel')}
      </p>
      <EstimateBreakdown breakdown={breakdown} locale={locale} />
      <EstimateNotice />
      <p className="text-xs text-gray-500">{t('runs.estimate.note')}</p>
    </section>
  );
}
