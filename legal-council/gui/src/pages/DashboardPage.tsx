import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, Briefcase, LayoutDashboard, Plus, Scale, BarChart3 } from 'lucide-react';
import { api, type Case } from '@/lib/api';
import { caseTitle } from '@/lib/format';
import { useSharedLoad } from '@/hooks/useSharedLoad';
import { Loadable } from '@/components/Loadable';

export default function DashboardPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const cases = useSharedLoad<Case[]>('cases', () => api.listCases());
  const list = cases.data ?? [];
  const recent = [...list].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 5);

  return (
    <div className="max-w-6xl mx-auto space-y-8">
      <div>
        <h1 className="text-3xl font-bold text-gray-100 flex items-center gap-3">
          <LayoutDashboard className="w-8 h-8 text-accent-primary" aria-hidden="true" />
          {t('dashboard.title')}
        </h1>
        <p className="text-sm text-gray-400 mt-1">{t('dashboard.welcome')}</p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="legal-card space-y-2">
          <div className="flex items-center gap-2">
            <Briefcase className="w-4 h-4 text-accent-primary" aria-hidden="true" />
            <span className="text-xs text-gray-500">{t('dashboard.totalCases')}</span>
          </div>
          <Loadable state={cases}>
            {() => <span className="text-2xl font-bold text-gray-100">{list.length}</span>}
          </Loadable>
        </div>
      </div>

      <div>
        <h2 className="text-sm font-semibold text-gray-300 mb-3">{t('dashboard.quickActions')}</h2>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <button
            type="button"
            onClick={() => navigate('/cases')}
            className="legal-card group text-left hover:border-accent-primary/40"
          >
            <Plus className="w-5 h-5 text-accent-primary mb-2" aria-hidden="true" />
            <p className="text-sm font-medium text-gray-200">{t('dashboard.createCase')}</p>
            <p className="text-xs text-gray-500 mt-0.5">{t('dashboard.createCaseHint')}</p>
            <ArrowRight
              className="w-4 h-4 text-gray-600 group-hover:text-accent-primary mt-2"
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            onClick={() => navigate('/cases')}
            className="legal-card group text-left hover:border-accent-primary/40"
          >
            <Briefcase className="w-5 h-5 text-accent-warning mb-2" aria-hidden="true" />
            <p className="text-sm font-medium text-gray-200">{t('dashboard.goCases')}</p>
            <p className="text-xs text-gray-500 mt-0.5">
              {t('cases.total', { count: list.length })}
            </p>
            <ArrowRight
              className="w-4 h-4 text-gray-600 group-hover:text-accent-primary mt-2"
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            onClick={() => navigate('/insights')}
            className="legal-card group text-left hover:border-accent-primary/40"
          >
            <BarChart3 className="w-5 h-5 text-accent-secondary mb-2" aria-hidden="true" />
            <p className="text-sm font-medium text-gray-200">{t('dashboard.viewInsights')}</p>
            <p className="text-xs text-gray-500 mt-0.5">{t('dashboard.viewInsightsHint')}</p>
            <ArrowRight
              className="w-4 h-4 text-gray-600 group-hover:text-accent-primary mt-2"
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      <div>
        <h2 className="text-sm font-semibold text-gray-300 mb-3">{t('dashboard.recentCases')}</h2>
        {recent.length === 0 ? (
          <div className="legal-card text-center py-8">
            <p className="text-sm text-gray-500">{cases.data ? t('cases.empty') : ''}</p>
          </div>
        ) : (
          <ul className="space-y-2">
            {recent.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => navigate(`/cases/${c.id}`)}
                  className="w-full legal-card flex items-center justify-between group text-left"
                >
                  <span className="flex items-center gap-3 min-w-0">
                    <Scale
                      className="w-4 h-4 text-accent-primary flex-shrink-0"
                      aria-hidden="true"
                    />
                    <span className="text-sm font-medium text-gray-200 truncate">
                      {caseTitle(c)}
                    </span>
                  </span>
                  <ArrowRight
                    className="w-4 h-4 text-gray-600 group-hover:text-accent-primary flex-shrink-0"
                    aria-hidden="true"
                  />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
