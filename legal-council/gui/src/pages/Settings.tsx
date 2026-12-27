import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';
import { api, type SettingsView } from '@/lib/api';
import { useSharedLoad } from '@/hooks/useSharedLoad';
import ConnectionSection from './settings/ConnectionSection';
import LanguageSection from './settings/LanguageSection';
import EngineSection from './settings/EngineSection';
import ProvidersSection from './settings/ProvidersSection';
import LegacySection from './settings/LegacySection';
import AboutSection from './settings/AboutSection';

/**
 * Settings page: the sections in order. The server settings are read once here and shared by the
 * engine and provider sections, which reload it after their own saves.
 */
export default function SettingsPage() {
  const { t } = useTranslation();
  const connected = useStore((s) => s.connection === 'connected');
  const settings = useSharedLoad<SettingsView>(connected ? 'settings' : null, () =>
    api.getSettings(),
  );

  return (
    <div className="max-w-3xl mx-auto space-y-8">
      <div>
        <h1 className="text-2xl font-bold text-gray-100 mb-1">{t('settings.title')}</h1>
      </div>
      <ConnectionSection />
      <LanguageSection />
      <EngineSection settings={settings} />
      <ProvidersSection settings={settings} />
      <LegacySection />
      <AboutSection />
    </div>
  );
}
