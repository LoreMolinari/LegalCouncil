import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';
import type { SettingsView } from '@/lib/api';
import type { LoadState } from '@/hooks/useLoad';
import ProviderKeys from '@/components/ProviderKeys';
import { Shield } from 'lucide-react';

/** Provider keys: write-only, stored by the server. Shown once the settings have loaded. */
export default function ProvidersSection({ settings }: { settings: LoadState<SettingsView> }) {
  const { t } = useTranslation();
  const connected = useStore((s) => s.connection === 'connected');
  return (
    <section className="legal-card space-y-4" aria-labelledby="providers-title">
      <div className="flex items-center gap-2">
        <Shield className="w-5 h-5 text-accent-primary" aria-hidden="true" />
        <h2 id="providers-title" className="text-sm font-semibold text-gray-100">
          {t('settings.providers.title')}
        </h2>
      </div>
      <p className="text-xs text-gray-400">{t('settings.providers.lead')}</p>
      {!connected ? (
        <p className="text-xs text-accent-warning">{t('settings.serverSettings.unavailable')}</p>
      ) : settings.data && settings.data.providers.length > 0 ? (
        <ProviderKeys view={settings.data} onUpdated={settings.setData} />
      ) : settings.data ? (
        <p className="text-xs text-gray-500">{t('settings.providers.none')}</p>
      ) : null}
    </section>
  );
}
