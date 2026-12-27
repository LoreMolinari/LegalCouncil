import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useStore } from '@/lib/store';
import { api, type Case } from '@/lib/api';
import { caseTitle, formatDate, localeFor } from '@/lib/format';
import { useSharedLoad } from '@/hooks/useSharedLoad';
import { EmptyState } from '@/components/ui';
import { Loadable } from '@/components/Loadable';
import CreateCaseForm from './cases/CreateCaseForm';
import { Briefcase, Eye, FileText, Plus, Search } from 'lucide-react';

function CaseListItem({
  item,
  locale,
  onOpen,
}: {
  item: Case;
  locale: string;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="w-full legal-card text-left group hover:border-accent-primary/30 flex items-center justify-between gap-4"
      >
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-gray-100 truncate">{caseTitle(item)}</span>
            <span className="legal-badge bg-legal-800/50 text-legal-300">
              {t(`cases.procedureType.${item.procedure_type}`)}
            </span>
            <span className="legal-badge bg-legal-800/50 text-legal-300">
              {t(`cases.roles.${item.role}`)}
            </span>
            <span
              className={`legal-badge ${
                item.dossier_finalized
                  ? 'bg-accent-success/10 text-accent-success'
                  : 'bg-gray-700/60 text-gray-300'
              }`}
            >
              {item.dossier_finalized ? t('cases.dossierFinalized') : t('cases.dossierDraft')}
            </span>
          </div>
          <p className="text-xs text-gray-500">
            {t('cases.startDate')}: {formatDate(item.proceeding_start_date, locale)}
          </p>
        </div>
        <span className="flex items-center gap-1 text-xs text-gray-400 group-hover:text-accent-secondary flex-shrink-0">
          <Eye className="w-4 h-4" aria-hidden="true" />
          {t('cases.view')}
        </span>
      </button>
    </li>
  );
}

function CaseSearchBar({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { t } = useTranslation();
  return (
    <div className="relative">
      <label htmlFor="case-search" className="sr-only">
        {t('cases.searchLabel')}
      </label>
      <Search
        className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500"
        aria-hidden="true"
      />
      <input
        id="case-search"
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="legal-input pl-10"
        placeholder={t('cases.searchPlaceholder')}
      />
    </div>
  );
}

function CasesListBody({
  total,
  filtered,
  locale,
  onCreate,
  onOpen,
}: {
  total: number;
  filtered: Case[];
  locale: string;
  onCreate: () => void;
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  if (total === 0) {
    return (
      <EmptyState
        icon={<FileText className="w-16 h-16" />}
        message={t('cases.empty')}
        action={
          <button type="button" onClick={onCreate} className="legal-btn-primary gap-2">
            <Plus className="w-4 h-4" aria-hidden="true" />
            {t('cases.createCase')}
          </button>
        }
      />
    );
  }
  if (filtered.length === 0) return <p className="text-sm text-gray-500">{t('cases.noResults')}</p>;
  return (
    <ul className="space-y-3">
      {filtered.map((c) => (
        <CaseListItem key={c.id} item={c} locale={locale} onOpen={() => onOpen(c.id)} />
      ))}
    </ul>
  );
}

function CasesHeader({
  hasData,
  total,
  showForm,
  onToggleForm,
}: {
  hasData: boolean;
  total: number;
  showForm: boolean;
  onToggleForm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between gap-4 flex-wrap">
      <div>
        <h1 className="text-2xl font-bold text-gray-100 flex items-center gap-3">
          <Briefcase className="w-6 h-6 text-accent-primary" aria-hidden="true" />
          {t('cases.title')}
        </h1>
        {hasData && (
          <p className="text-sm text-gray-400 mt-1">{t('cases.total', { count: total })}</p>
        )}
      </div>
      <button
        type="button"
        onClick={onToggleForm}
        className="legal-btn-primary gap-2"
        aria-expanded={showForm}
      >
        <Plus className="w-4 h-4" aria-hidden="true" />
        {t('cases.createCase')}
      </button>
    </div>
  );
}

export default function CasesPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const locale = localeFor(useStore((s) => s.language));
  const cases = useSharedLoad<Case[]>('cases', () => api.listCases());
  const [showForm, setShowForm] = useState(false);
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const filtered = (cases.data ?? []).filter(
    (c) =>
      !term ||
      c.id.toLowerCase().includes(term) ||
      (c.name ?? '').toLowerCase().includes(term) ||
      t(`cases.procedureType.${c.procedure_type}`).toLowerCase().includes(term) ||
      t(`cases.roles.${c.role}`).toLowerCase().includes(term),
  );
  const total = cases.data?.length ?? 0;

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <CasesHeader
        hasData={Boolean(cases.data)}
        total={total}
        showForm={showForm}
        onToggleForm={() => setShowForm((v) => !v)}
      />
      {showForm && (
        <CreateCaseForm
          onCancel={() => setShowForm(false)}
          onCreated={(created) => {
            setShowForm(false);
            navigate(`/cases/${created.id}`);
          }}
        />
      )}
      {cases.data && total > 0 && <CaseSearchBar value={search} onChange={setSearch} />}
      <Loadable state={cases} errorFirst>
        {() => (
          <CasesListBody
            total={total}
            filtered={filtered}
            locale={locale}
            onCreate={() => setShowForm(true)}
            onOpen={(id) => navigate(`/cases/${id}`)}
          />
        )}
      </Loadable>
    </div>
  );
}
