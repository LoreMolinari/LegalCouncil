import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';
import type { SettingsView } from '@/lib/api';
import type { LoadState } from '@/hooks/useLoad';
import { EstimateNotice } from '@/components/ui';
import { Loadable } from '@/components/Loadable';
import { EngineSettingsFields } from '@/components/EngineSettingsFields';
import { Server } from 'lucide-react';
import ServerSettingsForm from './ServerSettingsForm';

/** The server's engine settings: provider, model, proxy URL (saved as edited) and the numeric form. */
export default function EngineSection({ settings }: { settings: LoadState<SettingsView> }) {
  const { t } = useTranslation();
  const connected = useStore((s) => s.connection === 'connected');
  return (
    <section className="legal-card space-y-4" aria-labelledby="engine-title">
      <div className="flex items-center gap-2">
        <Server className="w-5 h-5 text-accent-success" aria-hidden="true" />
        <h2 id="engine-title" className="text-sm font-semibold text-gray-100">
          {t('settings.serverSettings.title')}
        </h2>
      </div>
      <p className="text-xs text-gray-400">{t('settings.serverSettings.lead')}</p>
      <EstimateNotice />
      {!connected ? (
        <p className="text-xs text-accent-warning">{t('settings.serverSettings.unavailable')}</p>
      ) : (
        <Loadable state={settings}>
          {(view) => (
            <>
              <EngineSettingsFields
                view={view}
                onSaved={settings.setData}
                idPrefix="set"
                alwaysShowLitellmUrl
              />
              <ServerSettingsForm view={view} onSaved={settings.setData} />
            </>
          )}
        </Loadable>
      )}
    </section>
  );
}
