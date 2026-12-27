import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, BarChart3, FileText } from 'lucide-react';
import { api, ApiError, type Case, type DocumentView, type RunView } from '@/lib/api';
import { localeFor, shortId } from '@/lib/format';
import { useLoad } from '@/hooks/useLoad';
import { useSharedLoad } from '@/hooks/useSharedLoad';
import { useRunPolling } from '@/hooks/useRunPolling';
import { EmptyState, ErrorNotice, LoadingText } from '@/components/ui';
import { Loadable } from '@/components/Loadable';
import DocumentUpload from '@/components/DocumentUpload';
import DossierEditor from '@/components/DossierEditor';
import RunSetup from '@/components/RunSetup';
import RunMonitor from '@/components/RunMonitor';
import ResultsView from '@/components/ResultsView';
import CrossRunComparison from '@/components/CrossRunComparison';
import InsightsPanel from '@/components/InsightsPanel';
import CourtroomScreen from '@/components/CourtroomScreen';
import CaseHeader from './case/CaseHeader';
import CaseTabs, { TABS, type TabKey } from './case/CaseTabs';
import DeleteCaseSection from './case/DeleteCaseSection';

function InactiveTabPanels({ activeTab }: { activeTab: TabKey }) {
  return (
    <>
      {TABS.filter((tab) => tab.key !== activeTab).map((tab) => (
        <div
          key={tab.key}
          role="tabpanel"
          id={`panel-${tab.key}`}
          aria-labelledby={`tab-${tab.key}`}
          hidden
        />
      ))}
    </>
  );
}

/** Run selector dropdown shared by Results and Courtroom tabs. */
function RunSelector({
  runs,
  effectiveRunId,
  onSelect,
  label,
  selectId,
  t,
}: {
  runs: RunView[];
  effectiveRunId: string | null;
  onSelect: (id: string) => void;
  label: string;
  selectId: string;
  t: (k: string) => string;
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={selectId} className="text-xs text-gray-400">
        {label}
      </label>
      <select
        id={selectId}
        value={effectiveRunId ?? ''}
        onChange={(e) => onSelect(e.target.value)}
        className="legal-input w-full sm:w-96 text-sm font-mono"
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

/** The simulation tab panel. */
function SimulationTab({
  current,
  runs,
  runsLoad,
  effectiveRunId,
  setSelectedRunId,
  setSelectedTab,
}: {
  current: Case;
  runs: RunView[];
  runsLoad: ReturnType<typeof useLoad<RunView[]>>;
  effectiveRunId: string | null;
  setSelectedRunId: (id: string | null) => void;
  setSelectedTab: (key: TabKey) => void;
}) {
  return (
    <div className="space-y-6">
      <div id="new-run-setup" tabIndex={-1}>
        <RunSetup
          caseId={current.id}
          procedureType={current.procedure_type}
          dossierFinalized={current.dossier_finalized}
          onCreated={(run) => {
            setSelectedRunId(run.id);
            runsLoad.reload();
          }}
        />
      </div>
      <Loadable state={runsLoad}>
        {() => (
          <RunMonitor
            runs={runs}
            selectedRunId={effectiveRunId}
            onSelect={setSelectedRunId}
            onRunsChanged={() => runsLoad.reload()}
            onOpenResults={(runId) => {
              setSelectedRunId(runId);
              setSelectedTab('results');
            }}
          />
        )}
      </Loadable>
    </div>
  );
}

/** The results tab panel. */
function ResultsTab({
  runs,
  effectiveRunId,
  selectedRun,
  t,
  onSelect,
}: {
  runs: RunView[];
  effectiveRunId: string | null;
  selectedRun: RunView | null;
  t: (k: string) => string;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="space-y-4">
      {runs.length === 0 ? (
        <EmptyState icon={<BarChart3 className="w-12 h-12" />} message={t('results.noRun')} />
      ) : (
        <>
          <RunSelector
            runs={runs}
            effectiveRunId={effectiveRunId}
            onSelect={onSelect}
            label={t('runs.list.title')}
            selectId="results-run"
            t={t}
          />
          {effectiveRunId && selectedRun && (
            <ResultsView
              key={effectiveRunId}
              runId={effectiveRunId}
              runStatus={selectedRun.status}
            />
          )}
        </>
      )}
    </div>
  );
}

/** The courtroom tab panel. */
function CourtroomTab({
  runs,
  effectiveRunId,
  t,
  onSelect,
}: {
  runs: RunView[];
  effectiveRunId: string | null;
  t: (k: string) => string;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="space-y-4">
      {runs.length === 0 ? (
        <EmptyState icon={<BarChart3 className="w-12 h-12" />} message={t('results.noRun')} />
      ) : (
        <>
          <RunSelector
            runs={runs}
            effectiveRunId={effectiveRunId}
            onSelect={onSelect}
            label={t('runs.list.title')}
            selectId="courtroom-run"
            t={t}
          />
          {effectiveRunId && (
            <CourtroomScreen key={effectiveRunId} runId={effectiveRunId} embedded />
          )}
        </>
      )}
    </div>
  );
}

/** The not-found / error state rendered before the case loads. */
function CaseLoadState({
  caseLoad,
  t,
  navigate,
}: {
  caseLoad: ReturnType<typeof useLoad<Case>>;
  t: (k: string) => string;
  navigate: ReturnType<typeof useNavigate>;
}) {
  if (caseLoad.loading && !caseLoad.data) return <LoadingText label={t('common.loading')} />;
  if (caseLoad.error && !caseLoad.data) {
    const notFound = caseLoad.error instanceof ApiError && caseLoad.error.status === 404;
    return (
      <div className="space-y-4 max-w-3xl mx-auto">
        <button
          type="button"
          onClick={() => navigate('/cases')}
          className="legal-btn-secondary gap-2"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          {t('caseDetail.backToCases')}
        </button>
        {notFound ? (
          <EmptyState
            icon={<FileText className="w-16 h-16" />}
            message={t('caseDetail.notFound')}
          />
        ) : (
          <ErrorNotice
            error={caseLoad.error}
            onRetry={caseLoad.reload}
            title={t('caseDetail.loadFailed')}
          />
        )}
      </div>
    );
  }
  return null;
}

/**
 * The selected run, falling back to the newest. Keyed by case id and checked against the case's
 * runs: the page stays mounted across /cases/:id changes, so a run picked in one case must not
 * carry over to the next.
 */
function useRunSelection(caseId: string, runs: RunView[]) {
  const [selection, setSelection] = useState<{ caseId: string; runId: string | null }>({
    caseId,
    runId: null,
  });
  const selectedRunId = selection.caseId === caseId ? selection.runId : null;
  const selectedRun = runs.find((r) => r.id === selectedRunId) ?? runs[0] ?? null;
  return {
    selectedRun,
    effectiveRunId: selectedRun?.id ?? null,
    setSelectedRunId: (runId: string | null) => setSelection({ caseId, runId }),
  };
}

/** Main case detail page — thin controller wiring tabs to data. */
export default function CaseDetailPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { id = '' } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const language = useStore((s) => s.language);
  const locale = localeFor(language);

  const caseLoad = useLoad<Case>(() => api.getCase(id), [id]);
  const runsLoad = useLoad<RunView[]>(() => api.listRuns(id), [id]);
  const docsLoad = useSharedLoad<DocumentView[]>(id ? `documents:${id}` : null, () =>
    api.listDocuments(id),
  );

  // Spend changes while a run executes. The running run's poll (shared with RunMonitor, one poller
  // per run) refreshes the list on each tick; no separate interval.
  const runningId = (runsLoad.data ?? []).find((r) => r.status === 'running')?.id ?? null;
  useRunPolling(runningId, { onTick: runsLoad.reload });

  const requested = searchParams.get('tab') as TabKey | null;
  const activeTab: TabKey = TABS.some((tab) => tab.key === requested)
    ? (requested as TabKey)
    : 'documents';
  const setTab = (key: TabKey) => setSearchParams({ tab: key }, { replace: true });

  const runs = runsLoad.data ?? [];
  const { selectedRun, effectiveRunId, setSelectedRunId } = useRunSelection(id, runs);

  // Show loading or error only until a case is available.
  const current = caseLoad.data;
  if (!current) return <CaseLoadState caseLoad={caseLoad} t={t} navigate={navigate} />;

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <div className="flex items-start gap-4">
        <button
          type="button"
          onClick={() => navigate('/cases')}
          className="p-2 rounded-md text-gray-400 hover:text-white hover:bg-dark-elevated transition-colors"
          aria-label={t('caseDetail.backToCases')}
        >
          <ArrowLeft className="w-5 h-5" aria-hidden="true" />
        </button>
        <CaseHeader
          current={current}
          locale={locale}
          onRenamed={(updated) => caseLoad.setData(updated)}
        />
      </div>

      <CaseTabs activeTab={activeTab} onSelect={setTab} />
      <InactiveTabPanels activeTab={activeTab} />
      <div
        role="tabpanel"
        id={`panel-${activeTab}`}
        aria-labelledby={`tab-${activeTab}`}
        className="space-y-4"
      >
        {activeTab === 'documents' && (
          <DocumentUpload
            caseId={current.id}
            procedureType={current.procedure_type}
            dossierFinalized={current.dossier_finalized}
          />
        )}

        {activeTab === 'dossier' && (
          <DossierEditor caseId={current.id} onChanged={() => caseLoad.reload()} />
        )}

        {activeTab === 'simulation' && (
          <SimulationTab
            current={current}
            runs={runs}
            runsLoad={runsLoad}
            effectiveRunId={effectiveRunId}
            setSelectedRunId={setSelectedRunId}
            setSelectedTab={setTab}
          />
        )}

        {activeTab === 'results' && (
          <ResultsTab
            runs={runs}
            effectiveRunId={effectiveRunId}
            selectedRun={selectedRun}
            t={t}
            onSelect={setSelectedRunId}
          />
        )}

        {activeTab === 'comparison' && <CrossRunComparison runs={runs} />}

        {activeTab === 'insights' && <InsightsPanel caseId={current.id} />}

        {activeTab === 'courtroom' && (
          <CourtroomTab
            runs={runs}
            effectiveRunId={effectiveRunId}
            t={t}
            onSelect={setSelectedRunId}
          />
        )}
      </div>

      <DeleteCaseSection
        caseId={current.id}
        runs={runs}
        documentCount={docsLoad.data?.length ?? 0}
      />
    </div>
  );
}
