import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';
import { changeLanguage } from '@/lib/language';
import { Globe } from 'lucide-react';

export default function LanguageSection() {
  const { t } = useTranslation();
  const language = useStore((s) => s.language);

  const languageButton = (lang: 'it' | 'en') => (
    <button
      type="button"
      aria-pressed={language === lang}
      onClick={() => void changeLanguage(lang)}
      className={`flex-1 p-4 rounded-lg border text-sm font-medium transition-all ${
        language === lang
          ? 'bg-accent-primary/10 border-accent-primary text-accent-secondary ring-1 ring-accent-primary/30'
          : 'bg-dark-elevated border-dark-border text-gray-400 hover:text-gray-200 hover:border-dark-border/80'
      }`}
    >
      {t(`common.language.${lang}`)}
    </button>
  );

  return (
    <section className="legal-card space-y-4" aria-labelledby="language-title">
      <div className="flex items-center gap-2">
        <Globe className="w-5 h-5 text-accent-primary" aria-hidden="true" />
        <h2 id="language-title" className="text-sm font-semibold text-gray-100">
          {t('settings.language')}
        </h2>
      </div>
      <div className="flex gap-3">
        {languageButton('it')}
        {languageButton('en')}
      </div>
    </section>
  );
}
