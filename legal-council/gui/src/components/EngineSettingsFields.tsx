import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, type SettingsView } from '@/lib/api';
import { useEngineSettings, type EngineField } from '@/hooks/useEngineSettings';
import LocalhostProxyWarning from './LocalhostProxyWarning';
import { ErrorNotice, FieldError } from './ui';

interface EngineSettingsFieldsProps {
  view: SettingsView;
  /** Receives the settings the server returns after each save. */
  onSaved: (view: SettingsView) => void;
  /** Prefix for element ids, so two screens can render the fields without clashing. */
  idPrefix: string;
  /**
   * Show the LiteLLM proxy URL whatever provider is chosen. Settings sets it, so the URL can be
   * edited without first making LiteLLM the provider runs use. Otherwise it shows only for LiteLLM.
   */
  alwaysShowLitellmUrl?: boolean;
}

/** Enter saves the field instead of submitting the surrounding form with the old value. */
function blurOnEnter(e: KeyboardEvent<HTMLInputElement>): void {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  e.currentTarget.blur();
}

function LitellmUrlField({
  editor,
  id,
  view,
  error,
  describedBy,
  environmentHint,
}: {
  editor: ReturnType<typeof useEngineSettings>;
  id: string;
  view: SettingsView;
  error: string | null;
  describedBy: string | undefined;
  environmentHint: JSX.Element | null;
}): JSX.Element {
  const { t } = useTranslation();
  const suggestion = view.litellm_base_url_suggestion;
  const warningId = suggestion ? `${id}-localhost` : undefined;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-xs text-gray-400">
        {t('settings.serverSettings.litellmBaseUrl')}
      </label>
      <input
        id={id}
        type="url"
        value={editor.litellmUrl}
        disabled={view.config_sources.litellm_base_url === 'environment'}
        onChange={(e) => editor.setLitellmUrlDraft(e.target.value)}
        onBlur={() => void editor.commitLitellmUrl()}
        onKeyDown={blurOnEnter}
        className="legal-input font-mono text-sm"
        placeholder="http://127.0.0.1:4000"
        spellCheck={false}
        aria-invalid={error !== null}
        aria-describedby={[describedBy, warningId].filter(Boolean).join(' ') || undefined}
      />
      <p id={`${id}-hint`} className="text-xs text-gray-500">
        {t('settings.serverSettings.litellmBaseUrlHint')}
      </p>
      <LocalhostProxyWarning id={warningId} suggestion={suggestion} />
      {environmentHint}
      <FieldError id={`${id}-error`} message={error} />
    </div>
  );
}

/**
 * Provider, model and LiteLLM proxy URL fields. Settings and run setup both use them, so the
 * settings a run reads are edited and saved the same way everywhere (see useEngineSettings).
 */
export function EngineSettingsFields({
  view,
  onSaved,
  idPrefix,
  alwaysShowLitellmUrl = false,
}: EngineSettingsFieldsProps): JSX.Element {
  const { t } = useTranslation();
  const editor = useEngineSettings(view, onSaved);
  const ids = {
    provider: `${idPrefix}-provider`,
    model: `${idPrefix}-model`,
    url: `${idPrefix}-litellm-url`,
  };
  const validation =
    editor.error instanceof ApiError && editor.error.code === 'validation_failed'
      ? editor.error
      : null;
  const fieldError = (field: EngineField): string | null =>
    validation !== null && editor.errorField === field ? validation.message : null;
  const describedBy = (field: EngineField, id: string, hint?: string): string | undefined =>
    [
      fieldError(field) ? `${id}-error` : hint,
      view.config_sources[field] === 'environment' ? `${id}-environment` : undefined,
    ]
      .filter(Boolean)
      .join(' ') || undefined;
  const environmentHint = (field: EngineField, id: string) =>
    view.config_sources[field] === 'environment' ? (
      <p id={`${id}-environment`} className="text-xs text-gray-500">
        {t('settings.serverSettings.engineFromEnvironment')}
      </p>
    ) : null;

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <label htmlFor={ids.provider} className="text-xs text-gray-400">
            {t('settings.serverSettings.defaultProvider')}
          </label>
          <select
            id={ids.provider}
            value={editor.provider}
            disabled={view.config_sources.default_provider === 'environment'}
            onChange={(e) => void editor.changeProvider(e.target.value)}
            className="legal-input text-sm"
            aria-invalid={fieldError('default_provider') !== null}
            aria-describedby={describedBy('default_provider', ids.provider)}
          >
            {editor.providerOptions.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
          {environmentHint('default_provider', ids.provider)}
          <FieldError id={`${ids.provider}-error`} message={fieldError('default_provider')} />
        </div>
        <div className="space-y-1.5">
          <label htmlFor={ids.model} className="text-xs text-gray-400">
            {t('settings.serverSettings.defaultModel')}
          </label>
          <input
            id={ids.model}
            type="text"
            value={editor.model}
            disabled={view.config_sources.default_model === 'environment'}
            onChange={(e) => editor.setModelDraft(e.target.value)}
            onBlur={() => void editor.commitModel()}
            onKeyDown={blurOnEnter}
            className="legal-input font-mono text-sm"
            spellCheck={false}
            aria-invalid={fieldError('default_model') !== null}
            aria-describedby={describedBy('default_model', ids.model, `${ids.model}-hint`)}
          />
          {environmentHint('default_model', ids.model)}
          <FieldError id={`${ids.model}-error`} message={fieldError('default_model')} />
        </div>
      </div>
      <p id={`${ids.model}-hint`} className="text-xs text-gray-500">
        {t('settings.serverSettings.defaultModelHint')}
      </p>
      {(alwaysShowLitellmUrl || editor.showLitellmUrl) && (
        <LitellmUrlField
          editor={editor}
          id={ids.url}
          view={view}
          error={fieldError('litellm_base_url')}
          describedBy={describedBy('litellm_base_url', ids.url, `${ids.url}-hint`)}
          environmentHint={environmentHint('litellm_base_url', ids.url)}
        />
      )}
      <p className="text-xs text-gray-500" role="status" aria-live="polite">
        {editor.saving
          ? t('settings.serverSettings.engineSaving')
          : t('settings.serverSettings.engineSavedOnChange')}
      </p>
      {editor.error != null && validation === null && <ErrorNotice error={editor.error} />}
    </div>
  );
}
