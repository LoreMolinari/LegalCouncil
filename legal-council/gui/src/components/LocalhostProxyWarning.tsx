import { useTranslation } from 'react-i18next';

interface Props {
  /** `litellm_base_url_suggestion` of the settings: null or missing when the address is fine. */
  suggestion: string | null | undefined;
  id?: string;
}

/** Warns that the LiteLLM proxy URL uses `localhost`. The server decides; the address still works. */
export default function LocalhostProxyWarning({ suggestion, id }: Props) {
  const { t } = useTranslation();
  if (!suggestion) return null;
  return (
    <p id={id} role="alert" className="text-xs text-accent-warning break-words">
      {t('settings.serverSettings.litellmLocalhostWarning', { suggestion })}
    </p>
  );
}
