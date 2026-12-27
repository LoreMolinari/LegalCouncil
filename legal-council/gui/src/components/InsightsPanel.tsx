import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type InsightView, type InsightsResponse } from '@/lib/api';
import { useLoad } from '@/hooks/useLoad';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { EmptyState, ErrorNotice, SimulatedNotice } from './ui';
import { Loadable } from './Loadable';
import {
  BarChart3,
  CheckCircle2,
  Lightbulb,
  Sparkles,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import toast from 'react-hot-toast';

/** Generic renderer for values without a known layout. Text is rendered as text only. */
function Value({ value }: { value: unknown }) {
  const { t } = useTranslation();
  if (value === null || value === undefined)
    return <span className="text-gray-500">{t('insights.null')}</span>;
  if (typeof value === 'string')
    return <span className="whitespace-pre-wrap leading-relaxed">{value}</span>;
  if (typeof value === 'number' || typeof value === 'boolean')
    return <span className="font-mono">{String(value)}</span>;
  if (Array.isArray(value)) {
    return (
      <ul className="list-disc pl-5 space-y-1">
        {value.map((item, i) => (
          <li key={i}>
            <Value value={item} />
          </li>
        ))}
      </ul>
    );
  }
  return (
    <dl className="space-y-2">
      {Object.entries(value as Record<string, unknown>).map(([key, inner]) => (
        <div key={key}>
          <dt className="text-xs font-semibold text-gray-400">{key.replace(/_/g, ' ')}</dt>
          <dd>
            <Value value={inner} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Keys of an insight row the panel lays out or shows as metadata; any other key is shown as extra. */
const SHOWN_KEYS = new Set([
  'id',
  'case_id',
  'run_ids',
  'generated_at',
  'strengths',
  'weaknesses',
  'actionable_points',
]);

/** One insight item: its title and description, then the other fields as label/value pairs. */
function InsightItem({ item }: { item: unknown }) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return <Value value={item} />;
  const { title, description, id: _id, ...details } = item as Record<string, unknown>;
  return (
    <div className="space-y-1.5">
      {title !== undefined && <p className="text-sm font-medium text-gray-100">{String(title)}</p>}
      {description !== undefined && (
        <p className="text-sm text-gray-300 whitespace-pre-wrap leading-relaxed">
          {String(description)}
        </p>
      )}
      {Object.keys(details).length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
          {Object.entries(details).map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="text-gray-500">{key.replace(/_/g, ' ')}</dt>
              <dd className="text-gray-300 break-words">
                <Value value={value} />
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function Section({
  title,
  icon,
  tone,
  items,
}: {
  title: string;
  icon: ReactNode;
  tone: string;
  items: unknown;
}) {
  const { t } = useTranslation();
  const list = Array.isArray(items) ? items : items === undefined || items === null ? [] : [items];
  return (
    <section className="space-y-2" aria-label={title}>
      <h3 className="text-sm font-semibold text-gray-100 flex items-center gap-2">
        <span aria-hidden="true">{icon}</span>
        {title}
      </h3>
      {list.length === 0 ? (
        <p className="text-xs text-gray-500">{t('insights.null')}</p>
      ) : (
        <ul className="space-y-1.5">
          {list.map((item, i) => (
            <li key={i} className={`text-sm text-gray-300 rounded-lg p-2.5 ${tone}`}>
              <InsightItem item={item} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function InsightsPanel({ caseId }: { caseId: string }) {
  const { t } = useTranslation();
  const insights = useLoad<InsightsResponse | null>(() => api.getInsights(caseId), [caseId]);
  const generateAction = useAsyncAction();
  const generating = generateAction.busy;
  const generateError = generateAction.error;

  const generate = () =>
    generateAction.run(async () => {
      insights.setData(await api.generateInsights(caseId));
      toast.success(t('insights.generated'));
    });

  if (insights.error != null)
    return <ErrorNotice error={insights.error} onRetry={insights.reload} />;
  // Loading is shown by Loadable; the panel renders from data once it is there.
  if (insights.data === undefined) return <Loadable state={insights}>{() => null}</Loadable>;

  const generateButton = (
    <button
      type="button"
      onClick={() => void generate()}
      disabled={generating}
      className="legal-btn-primary gap-2"
    >
      <Sparkles className="w-4 h-4" aria-hidden="true" />
      {generating ? t('insights.generating') : t('insights.generate')}
    </button>
  );

  if (insights.data === null) {
    return (
      <div className="space-y-4">
        <SimulatedNotice />
        <EmptyState
          icon={<BarChart3 className="w-12 h-12" />}
          message={t('insights.notGenerated')}
          action={generateButton}
        />
        <ErrorNotice error={generateError} />
      </div>
    );
  }

  const content: InsightView | undefined = insights.data?.insights;
  const extra = content
    ? Object.fromEntries(Object.entries(content).filter(([k]) => !SHOWN_KEYS.has(k)))
    : {};
  const hasExtra = Object.keys(extra).length > 0;

  return (
    <div className="space-y-6">
      <SimulatedNotice />
      <p className="text-xs text-gray-400">
        {t('insights.lead')} {t('insights.asData')}
      </p>

      {!content ? (
        <p className="text-sm text-gray-500">{t('insights.noContent')}</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          <Section
            title={t('insights.strengths')}
            icon={<TrendingUp className="w-4 h-4 text-accent-success" />}
            tone="bg-accent-success/5"
            items={content.strengths}
          />
          <Section
            title={t('insights.weaknesses')}
            icon={<TrendingDown className="w-4 h-4 text-accent-danger" />}
            tone="bg-accent-danger/5"
            items={content.weaknesses}
          />
        </div>
      )}

      {content && (
        <Section
          title={t('insights.actionablePoints')}
          icon={<CheckCircle2 className="w-4 h-4 text-accent-primary" />}
          tone="bg-dark-elevated border border-dark-border"
          items={content.actionable_points}
        />
      )}

      {hasExtra && (
        <section className="legal-card space-y-2" aria-label={t('insights.other')}>
          <h3 className="text-sm font-semibold text-gray-100 flex items-center gap-2">
            <Lightbulb className="w-4 h-4 text-accent-warning" aria-hidden="true" />
            {t('insights.other')}
          </h3>
          <div className="text-sm text-gray-300">
            <Value value={extra} />
          </div>
        </section>
      )}

      <div className="flex items-center gap-3">{generateButton}</div>
      <ErrorNotice error={generateError} />
    </div>
  );
}
