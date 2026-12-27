import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, BarChart3 } from 'lucide-react';
import { api, type Case } from '@/lib/api';
import { caseTitle } from '@/lib/format';
import { useSharedLoad } from '@/hooks/useSharedLoad';
import { EmptyState, SimulatedNotice } from '@/components/ui';
import { Loadable } from '@/components/Loadable';

function NoCases() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <EmptyState
      icon={<BarChart3 className="w-16 h-16" />}
      message={t('insights.noCases')}
      action={
        <button type="button" onClick={() => navigate('/cases')} className="legal-btn-primary">
          {t('cases.createCase')}
        </button>
      }
    />
  );
}

/** Analysis is generated and shown per case. This page lists the cases and links to their Analysis tab. */
export default function InsightsPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const cases = useSharedLoad<Case[]>('cases', () => api.listCases());
  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-100 flex items-center gap-3">
          <BarChart3 className="w-7 h-7 text-accent-primary" aria-hidden="true" />
          {t('insights.title')}
        </h1>
        <p className="text-sm text-gray-400 mt-1">{t('insights.lead')}</p>
      </div>

      <SimulatedNotice />

      <Loadable state={cases} errorFirst empty={<NoCases />}>
        {(list) =>
          list.length === 0 ? (
            <NoCases />
          ) : (
            <section aria-labelledby="insights-cases-title" className="space-y-3">
              <h2 id="insights-cases-title" className="text-sm font-semibold text-gray-300">
                {t('insights.casesTitle')}
              </h2>
              <p className="text-xs text-gray-500">{t('insights.casesLead')}</p>
              <ul className="space-y-2">
                {list.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={() => navigate(`/cases/${c.id}?tab=insights`)}
                      className="w-full legal-card flex items-center justify-between gap-3 text-left group"
                    >
                      <span className="text-sm font-semibold text-gray-200 truncate">
                        {caseTitle(c)}
                      </span>
                      <span className="flex items-center gap-2 text-xs text-gray-400 group-hover:text-accent-secondary">
                        {t('insights.openCase')}
                        <ArrowRight className="w-4 h-4" aria-hidden="true" />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )
        }
      </Loadable>
    </div>
  );
}
