import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';
import {
  api,
  isTerminalRunStatus,
  type TextExportFormat,
  type Outcome,
  type RunResults,
  type RunStatus,
  type TranscriptPage,
} from '@/lib/api';
import { downloadText, formatUsd, localeFor } from '@/lib/format';
import { useLoad } from '@/hooks/useLoad';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { ErrorNotice, EstimateNotice, SimulatedNotice } from './ui';
import RunReportDownload from './RunReportDownload';
import { Loadable } from './Loadable';
import { Download, Gavel } from 'lucide-react';
import toast from 'react-hot-toast';

const PAGE_SIZE = 20;

const EXPORT_MIME: Record<TextExportFormat, string> = {
  md: 'text/markdown',
  json: 'application/json',
  ndjson: 'application/x-ndjson',
  txt: 'text/plain',
};

const OUTCOME_FIELDS = ['fatti', 'diritto', 'motivazione', 'dispositivo'] as const;

interface Props {
  runId: string;
  runStatus: RunStatus | null;
}

function OutcomesSection({ labelled, locale }: { labelled: Outcome[]; locale: string }) {
  const { t } = useTranslation();
  return (
    <section className="space-y-3" aria-labelledby="outcomes-title">
      <h3
        id="outcomes-title"
        className="text-sm font-semibold text-gray-100 flex items-center gap-2"
      >
        <Gavel className="w-4 h-4 text-accent-primary" aria-hidden="true" />
        {t('results.outcomes')}
      </h3>
      {labelled.length === 0 ? (
        <p className="text-sm text-gray-500">{t('results.noOutcomes')}</p>
      ) : (
        labelled.map((outcome) => (
          <article key={outcome.id} className="legal-card space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="legal-badge-simulated">{t('results.simulatedBadge')}</span>
              <span className="legal-badge bg-gray-700/60 text-gray-200">
                {t(`results.outcome.${outcome.normalized_outcome}`)}
              </span>
              <span className="text-xs text-gray-500 font-mono ml-auto">
                {t('results.spend')}: {formatUsd(outcome.total_spend_usd, locale)}
              </span>
            </div>
            {OUTCOME_FIELDS.map((field) =>
              outcome[field] ? (
                <section key={field}>
                  <h4 className="text-xs font-semibold text-gray-400">
                    {t(`results.fields.${field}`)}
                  </h4>
                  <p className="text-sm text-gray-300 whitespace-pre-wrap leading-relaxed">
                    {outcome[field]}
                  </p>
                </section>
              ) : null,
            )}
            {outcome.penal_part && (
              <section>
                <h4 className="text-xs font-semibold text-gray-400">
                  {t('results.fields.penal_part')}
                </h4>
                <p className="text-sm text-gray-300 whitespace-pre-wrap leading-relaxed">
                  {outcome.penal_part.dispositivo}
                </p>
              </section>
            )}
          </article>
        ))
      )}
    </section>
  );
}

function ExportSection({
  runId,
  busy,
  pending,
  error,
  onExport,
}: {
  runId: string;
  busy: boolean;
  pending: TextExportFormat | null;
  error: unknown;
  onExport: (format: TextExportFormat) => void;
}) {
  const { t } = useTranslation();
  const labelKey: Record<Exclude<TextExportFormat, 'ndjson'>, string> = {
    md: 'results.exportMd',
    json: 'results.exportJson',
    txt: 'results.exportTxt',
  };
  return (
    <section className="space-y-2" aria-labelledby="export-title">
      <h3 id="export-title" className="text-sm font-semibold text-gray-100">
        {t('results.export')}
      </h3>
      <div className="flex flex-wrap gap-2">
        {(['md', 'json', 'txt'] as const).map((format) => (
          <button
            key={format}
            type="button"
            onClick={() => onExport(format)}
            disabled={busy}
            className="legal-btn-secondary gap-1.5"
          >
            <Download className="w-4 h-4" aria-hidden="true" />
            {pending === format ? t('common.loading') : t(labelKey[format])}
          </button>
        ))}
        <RunReportDownload runId={runId} />
      </div>
      <ErrorNotice error={error} />
    </section>
  );
}

interface TranscriptSectionProps {
  transcript: ReturnType<typeof useLoad<TranscriptPage>>;
  page: number;
  pages: number;
  onPrev: () => void;
  onNext: () => void;
}

function TranscriptSection({ transcript, page, pages, onPrev, onNext }: TranscriptSectionProps) {
  const { t } = useTranslation();
  return (
    <section className="space-y-3" aria-labelledby="result-transcript-title">
      <h3 id="result-transcript-title" className="text-sm font-semibold text-gray-100">
        {t('results.transcript')}
      </h3>
      <Loadable state={transcript} errorFirst>
        {() => (
          <>
            <ol className="legal-card space-y-2 max-h-96 overflow-y-auto scrollbar-thin">
              {(transcript.data?.entries ?? []).map((entry) => (
                <li
                  key={entry.id}
                  className="text-xs text-gray-300 whitespace-pre-wrap break-words border-b border-dark-border/60 pb-2 last:border-b-0"
                >
                  {entry.content}
                </li>
              ))}
            </ol>
            <nav
              className="flex items-center justify-between gap-3"
              aria-label={t('results.transcript')}
            >
              <button
                type="button"
                onClick={onPrev}
                disabled={page === 0}
                className="legal-btn-secondary px-3 py-1.5 text-xs"
              >
                {t('results.previous')}
              </button>
              <span className="text-xs text-gray-400" aria-live="polite">
                {t('results.page', { page: page + 1, pages })}
              </span>
              <button
                type="button"
                onClick={onNext}
                disabled={!transcript.data || (page + 1) * PAGE_SIZE >= transcript.data.total}
                className="legal-btn-secondary px-3 py-1.5 text-xs"
              >
                {t('results.next')}
              </button>
            </nav>
          </>
        )}
      </Loadable>
    </section>
  );
}

function ResultsMetrics({
  spendUsd,
  transcriptCount,
  outcomeCount,
  locale,
}: {
  spendUsd: number;
  transcriptCount: number;
  outcomeCount: number;
  locale: string;
}) {
  const { t } = useTranslation();
  return (
    <dl className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
      <div className="legal-card">
        <dt className="text-xs text-gray-500">{t('results.spend')}</dt>
        <dd className="font-mono text-gray-100">{formatUsd(spendUsd, locale)}</dd>
      </div>
      <div className="legal-card">
        <dt className="text-xs text-gray-500">{t('results.transcriptCount')}</dt>
        <dd className="font-mono text-gray-100">{transcriptCount}</dd>
      </div>
      <div className="legal-card">
        <dt className="text-xs text-gray-500">{t('results.outcomes')}</dt>
        <dd className="font-mono text-gray-100">{outcomeCount}</dd>
      </div>
    </dl>
  );
}

function useResultsState(runId: string, runStatus: RunStatus | null) {
  const { t } = useTranslation();
  const finished = runStatus !== null && isTerminalRunStatus(runStatus);
  const results = useLoad<RunResults>(finished ? () => api.getResults(runId) : null, [
    runId,
    finished,
  ]);
  const [page, setPage] = useState(0);
  const transcript = useLoad<TranscriptPage>(
    finished
      ? () => api.getTranscript(runId, { limit: PAGE_SIZE, offset: page * PAGE_SIZE })
      : null,
    [runId, finished, page],
  );
  const exportAction = useAsyncAction<TextExportFormat>();
  const exportRun = (format: TextExportFormat) =>
    void exportAction.run(async () => {
      const { text } = await api.exportRun(runId, format);
      downloadText(`legal-council-run-${runId}.${format}`, text, EXPORT_MIME[format]);
      toast.success(t('results.exported'));
    }, format);
  return { finished, results, page, setPage, transcript, exportAction, exportRun };
}

export default function ResultsView({ runId, runStatus }: Props) {
  const { t } = useTranslation();
  const locale = localeFor(useStore((s) => s.language));
  const { finished, results, page, setPage, transcript, exportAction, exportRun } = useResultsState(
    runId,
    runStatus,
  );
  if (!finished) {
    return (
      <div className="space-y-3">
        <SimulatedNotice />
        <p className="text-sm text-gray-400">{t('results.notReady')}</p>
      </div>
    );
  }
  if (results.data === undefined) return <Loadable state={results}>{() => null}</Loadable>;
  const data = results.data;
  const labelled = data.outcomes.filter((o) => o.labelled_simulata === true);
  const hidden = data.outcomes.length - labelled.length;
  const pages = transcript.data ? Math.max(1, Math.ceil(transcript.data.total / PAGE_SIZE)) : 1;
  return (
    <div className="space-y-6">
      <SimulatedNotice />
      <p className="text-sm text-gray-300 p-3 rounded-lg bg-legal-900/40 border border-legal-700/40">
        {t('results.simulatedNotice')}
      </p>
      <ResultsMetrics
        spendUsd={data.total_spend_usd}
        transcriptCount={data.transcript_count}
        outcomeCount={labelled.length}
        locale={locale}
      />
      <EstimateNotice />
      {hidden > 0 && (
        <p role="alert" className="text-xs text-accent-danger">
          {t('results.hidden', { count: hidden })}
        </p>
      )}
      <OutcomesSection labelled={labelled} locale={locale} />
      <ExportSection
        runId={runId}
        busy={exportAction.busy}
        pending={exportAction.pending}
        error={exportAction.error}
        onExport={exportRun}
      />
      <TranscriptSection
        transcript={transcript}
        page={page}
        pages={pages}
        onPrev={() => setPage((p) => Math.max(0, p - 1))}
        onNext={() => setPage((p) => p + 1)}
      />
    </div>
  );
}
