import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Sparkles } from 'lucide-react';
import LocalhostProxyWarning from './LocalhostProxyWarning';

interface Props {
  destinationKey: string | null;
  providerText: string;
  proxySuggestion?: string | null;
  disabled: boolean;
  pending: boolean;
  onDraft: () => void;
}

export default function DossierAiDraft(props: Props) {
  const { t } = useTranslation();
  const [consent, setConsent] = useState(false);
  return (
    <section className="legal-card space-y-3" aria-labelledby="draft-ai-title">
      <h4
        id="draft-ai-title"
        className="text-sm font-semibold text-gray-100 flex items-center gap-2"
      >
        <Sparkles className="w-4 h-4 text-accent-warning" aria-hidden="true" />
        {t('dossier.draft.aiTitle')}
      </h4>
      <p className="text-xs text-gray-400">{t('dossier.draft.aiHint')}</p>
      <p className="text-xs text-gray-300">{props.providerText}</p>
      <LocalhostProxyWarning suggestion={props.proxySuggestion} />
      <div className="flex items-start gap-2">
        <input
          id="ai-consent"
          type="checkbox"
          checked={consent}
          onChange={(event) => setConsent(event.target.checked)}
          className="mt-0.5 h-4 w-4 accent-accent-primary"
        />
        <label htmlFor="ai-consent" className="text-xs text-gray-300">
          {t('dossier.draft.aiConsent')}
        </label>
      </div>
      <button
        type="button"
        className="legal-btn-secondary"
        disabled={props.disabled || !props.destinationKey || !consent}
        onClick={() => {
          setConsent(false);
          props.onDraft();
        }}
      >
        {props.pending ? t('dossier.draft.running') : t('dossier.draft.ai')}
      </button>
    </section>
  );
}
