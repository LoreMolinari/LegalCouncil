import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';

export default function AboutSection() {
  const { t } = useTranslation();
  const appVersion = useStore((s) => s.appVersion);
  return (
    <section className="legal-card space-y-2" aria-labelledby="about-title">
      <h2 id="about-title" className="text-sm font-semibold text-gray-100">
        {t('settings.about.title')}
      </h2>
      <p className="text-xs text-gray-400">
        {t('settings.about.version')}: v{appVersion || '?'} · {t('settings.about.api')}: v1
      </p>
    </section>
  );
}
