import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Play } from 'lucide-react';
import { api, type CostEstimate as Estimate, type RunView, type SettingsView } from '@/lib/api';
import { formatUsd } from '@/lib/format';
import { useSharedLoad } from '@/hooks/useSharedLoad';
import { useLoad } from '@/hooks/useLoad';
import CostEstimate from '../CostEstimate';
import LocalhostProxyWarning from '../LocalhostProxyWarning';
import { ErrorNotice } from '../ui';
import { destinationKey, launchDestinationFor, type LaunchDestination } from './launch-destination';

interface Props {
  run: RunView;
  cap: string;
  locale: string;
  busy: boolean;
  launching: boolean;
  onLaunch: (expected: LaunchDestination, onDestinationChanged: () => void) => Promise<boolean>;
}

/**
 * The destination the current settings select and an estimate priced for it. The estimate stored
 * with the run was priced for the settings at creation time, so it is not shown here.
 */
function useLaunchEstimate(run: RunView) {
  const settings = useSharedLoad<SettingsView>('settings', () => api.getSettings());
  const destination = settings.data ? launchDestinationFor(settings.data.config) : null;
  const key = destination ? JSON.stringify([run.id, destinationKey(destination)]) : null;
  const priced = useLoad<Estimate>(
    key && !settings.loading ? () => api.estimatePendingRun(run.id) : null,
    [key, settings.loading],
  );
  const estimate =
    !priced.loading && !priced.error && !settings.loading ? (priced.data ?? null) : null;
  return {
    settings,
    destination,
    key,
    estimate,
    error: priced.error,
    retryEstimate: priced.reload,
  };
}

function DestinationSummary({ view }: { view: SettingsView }) {
  const destination = launchDestinationFor(view.config);
  const { t } = useTranslation();
  const where =
    destination.provider === 'mock'
      ? t('dossier.draft.mockDestination')
      : `${destination.provider} (${destination.baseUrl || t('dossier.draft.urlMissing')})`;
  return (
    <>
      <dl
        className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs"
        data-testid="launch-destination"
      >
        <div>
          <dt className="text-gray-500">{t('settings.serverSettings.defaultProvider')}</dt>
          <dd className="font-mono text-gray-200 break-all">{where}</dd>
        </div>
        <div>
          <dt className="text-gray-500">{t('settings.serverSettings.defaultModel')}</dt>
          <dd className="font-mono text-gray-200 break-all">{destination.model}</dd>
        </div>
      </dl>
      {destination.provider === 'litellm' && (
        <LocalhostProxyWarning suggestion={view.litellm_base_url_suggestion} />
      )}
    </>
  );
}

/** Launch of a pending run: only after an explicit confirmation of cost and destination. */
export default function RunLaunchPanel({ run, cap, locale, busy, launching, onLaunch }: Props) {
  const { t } = useTranslation();
  const { settings, destination, key, estimate, error, retryEstimate } = useLaunchEstimate(run);
  const problem = settings.error ?? error;
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  const confirmed = estimate !== null && key !== null && confirmedFor === key;

  const launch = async () => {
    if (!destination || !confirmed) return;
    if (await onLaunch(destination, settings.reload)) setConfirmedFor(null);
  };

  return (
    <section className="legal-card space-y-3" aria-labelledby="launch-title">
      <h4 id="launch-title" className="text-sm font-semibold text-gray-100">
        {t('runs.detail.launchTitle')}
      </h4>
      <p className="text-xs text-gray-400">{t('runs.detail.pendingNote')}</p>
      {settings.data && <DestinationSummary view={settings.data} />}
      {problem ? (
        <ErrorNotice error={problem} onRetry={settings.error ? settings.reload : retryEstimate} />
      ) : estimate ? (
        <CostEstimate estimate={estimate} />
      ) : (
        <p className="text-xs text-gray-400">{t('runs.setup.estimating')}</p>
      )}
      <div className="flex items-start gap-2">
        <input
          id="launch-confirm"
          type="checkbox"
          checked={confirmed}
          disabled={estimate === null}
          onChange={(e) => setConfirmedFor(e.target.checked ? key : null)}
          className="mt-0.5 h-4 w-4 accent-accent-primary"
        />
        <label htmlFor="launch-confirm" className="text-xs text-gray-300">
          {t('runs.detail.launchConfirm')}
          {estimate && (
            <span className="block text-gray-500 mt-1">
              {t('runs.detail.launchBody', {
                estimate: formatUsd(estimate.cost_estimate_usd, locale),
                cap,
              })}
            </span>
          )}
        </label>
      </div>
      <button
        type="button"
        onClick={() => void launch()}
        disabled={!confirmed || busy}
        className="legal-btn-primary gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Play className="w-4 h-4" aria-hidden="true" />
        {launching ? t('runs.detail.launching') : t('runs.detail.launch')}
      </button>
    </section>
  );
}
