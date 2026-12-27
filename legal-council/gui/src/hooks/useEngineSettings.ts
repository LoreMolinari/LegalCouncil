import { useCallback, useRef, useState } from 'react';
import {
  api,
  isRunProvider,
  RUN_PROVIDERS,
  type SettingsPatch,
  type SettingsView,
} from '@/lib/api';

/** The settings this hook edits. A run reads all three when it launches. */
export type EngineField = 'default_provider' | 'default_model' | 'litellm_base_url';

interface EngineSettingsEditor {
  /** Provider ids the select offers: the run providers, plus the stored one if the server holds another. */
  providerOptions: string[];
  provider: string;
  /** The typed model, or the stored one when nothing is being typed. */
  model: string;
  /** The typed LiteLLM proxy URL, or the stored one. */
  litellmUrl: string;
  /** Shown only for LiteLLM: the URL is not used by other providers. */
  showLitellmUrl: boolean;
  saving: boolean;
  /** The last failed save, cleared by the next save. */
  error: unknown;
  /** The field the last failed save was for. */
  errorField: EngineField | null;
  /** Saves a provider straight away. */
  changeProvider: (provider: string) => Promise<void>;
  setModelDraft: (value: string) => void;
  setLitellmUrlDraft: (value: string) => void;
  /** Saves the typed model, trimmed, when it differs from the stored one. Call on blur. */
  commitModel: () => Promise<void>;
  /** Saves the typed URL, trimmed, when it differs from the stored one. Call on blur. */
  commitLitellmUrl: () => Promise<void>;
}

/**
 * Edits the provider, the model and the LiteLLM proxy URL with one save behaviour: a provider is
 * saved when it is chosen, a model or URL when its field loses focus. Each save sends only the
 * changed field. Saves run one after another, so a slower response cannot overwrite a newer one.
 * A failed save keeps the typed value so the user can correct it.
 */
export function useEngineSettings(
  view: SettingsView,
  onSaved: (view: SettingsView) => void,
): EngineSettingsEditor {
  const [modelDraft, setModelDraft] = useState<string | null>(null);
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [pending, setPending] = useState(0);
  const [failure, setFailure] = useState<{ error: unknown; field: EngineField } | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());

  const { default_provider: provider, default_model: model } = view.config;
  const litellmUrl = view.config.litellm_base_url ?? '';

  const save = useCallback(
    (field: EngineField, value: string, clearDraft?: (sent: string) => void): Promise<void> => {
      const patch: SettingsPatch = { [field]: value };
      setPending((n) => n + 1);
      const next = queue.current.then(async () => {
        setFailure(null);
        try {
          onSaved(await api.putSettings(patch));
          clearDraft?.(value);
        } catch (error) {
          // The server changed nothing; the typed value stays for the user to correct.
          setFailure({ error, field });
        } finally {
          setPending((n) => n - 1);
        }
      });
      queue.current = next;
      return next;
    },
    [onSaved],
  );

  // Clear a draft only if the user has not typed something else while it was saving.
  const clearIfSent =
    (setDraft: (update: (draft: string | null) => string | null) => void) => (sent: string) =>
      setDraft((draft) => (draft === null || draft.trim() === sent ? null : draft));

  const commitText = async (
    field: EngineField,
    draft: string | null,
    stored: string,
    setDraft: (update: (draft: string | null) => string | null) => void,
  ): Promise<void> => {
    if (draft === null) return;
    const value = draft.trim();
    if (value === stored) {
      setDraft(() => null);
      return;
    }
    await save(field, value, clearIfSent(setDraft));
  };

  return {
    providerOptions: isRunProvider(provider) ? [...RUN_PROVIDERS] : [provider, ...RUN_PROVIDERS],
    provider,
    model: modelDraft ?? model,
    litellmUrl: urlDraft ?? litellmUrl,
    showLitellmUrl: provider === 'litellm',
    saving: pending > 0,
    error: failure?.error ?? null,
    errorField: failure?.field ?? null,
    changeProvider: async (next) => {
      if (next !== provider) await save('default_provider', next);
    },
    setModelDraft,
    setLitellmUrlDraft: setUrlDraft,
    commitModel: () => commitText('default_model', modelDraft, model, setModelDraft),
    commitLitellmUrl: () => commitText('litellm_base_url', urlDraft, litellmUrl, setUrlDraft),
  };
}
