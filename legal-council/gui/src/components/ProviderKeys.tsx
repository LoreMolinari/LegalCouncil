import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Save, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { api, isRunProvider, type ProviderStatus, type SettingsView } from '@/lib/api';
import { ConfirmDialog, ErrorNotice } from '@/components/ui';
import { useAsyncAction } from '@/hooks/useAsyncAction';

/**
 * Provider keys. Keys are write-only: they go to the server's OS keychain and the server reports
 * only whether one is configured. The typed key is cleared once it is sent. Keys of the providers
 * runs can use are entered here; other providers only show their status. The LiteLLM proxy URL is
 * edited with the provider and model (EngineSettingsFields).
 */
export default function ProviderKeys({
  view,
  onUpdated,
}: {
  view: SettingsView;
  onUpdated: (view: SettingsView) => void;
}) {
  const { t } = useTranslation();
  const runProviders = view.providers.filter((p) => isRunProvider(p.id));
  const otherProviders = view.providers.filter((p) => !isRunProvider(p.id));

  return (
    <div className="space-y-4">
      {runProviders.map((p) => (
        <ProviderRow key={p.id} provider={p} onUpdated={onUpdated} />
      ))}
      {otherProviders.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs text-gray-500">{t('settings.providers.otherLead')}</p>
          <ul className="space-y-1">
            {otherProviders.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="font-mono text-gray-400">{p.id}</span>
                <KeyStatus provider={p} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function KeyStatus({ provider }: { provider: ProviderStatus }) {
  const { t } = useTranslation();
  return (
    <span className="flex items-center gap-3 text-xs">
      <span className={provider.key_configured ? 'text-accent-success' : 'text-accent-warning'}>
        {provider.key_configured
          ? t('settings.providers.keyConfigured')
          : t('settings.providers.keyMissing')}
      </span>
      {provider.key_configured && provider.source && (
        <span className="text-gray-500">
          {t('settings.providers.source', {
            source: t(`settings.sources.${provider.source}`, { defaultValue: provider.source }),
          })}
        </span>
      )}
    </span>
  );
}

function ProviderRow({
  provider,
  onUpdated,
}: {
  provider: ProviderStatus;
  onUpdated: (view: SettingsView) => void;
}) {
  const { t } = useTranslation();
  const isLiteLLM = provider.id === 'litellm';
  const [key, setKey] = useState('');
  const actions = useAsyncAction<'key' | 'remove'>();
  const [confirmRemove, setConfirmRemove] = useState(false);

  const run = (kind: 'key' | 'remove', action: () => Promise<SettingsView>, done: string) =>
    actions.run(async () => {
      onUpdated(await action());
      toast.success(done);
    }, kind);

  const saveKey = async () => {
    const sent = key;
    // Drop the key from the page whether or not the server accepts it.
    setKey('');
    await run(
      'key',
      () => api.setProviderKey(provider.id, sent),
      t('settings.providers.keySaved', { provider: provider.id }),
    );
  };

  const removeKey = async () => {
    setConfirmRemove(false);
    await run(
      'remove',
      () => api.removeProviderKey(provider.id),
      t('settings.providers.keyRemoved', { provider: provider.id }),
    );
  };

  const keyId = `provider-key-${provider.id}`;
  // Keys from the server's environment cannot be changed from here.
  const fromEnvironment = provider.key_configured && provider.source === 'environment';

  return (
    <div className="rounded-lg border border-dark-border bg-dark-elevated/40 p-3 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="font-mono text-gray-200">{provider.id}</span>
        <KeyStatus provider={provider} />
      </div>

      {fromEnvironment ? (
        <p className="text-xs text-gray-500">{t('settings.providers.fromEnvironment')}</p>
      ) : (
        <div className="space-y-1.5">
          <label htmlFor={keyId} className="text-xs text-gray-400">
            {isLiteLLM
              ? t('settings.providers.keyLabelOptional')
              : t('settings.providers.keyLabel')}
          </label>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              id={keyId}
              type="password"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              className="legal-input flex-1 font-mono"
              placeholder={
                provider.key_configured
                  ? t('settings.providers.replacePlaceholder')
                  : t('settings.providers.keyPlaceholder')
              }
              autoComplete="off"
              spellCheck={false}
            />
            <button
              type="button"
              onClick={() => void saveKey()}
              disabled={actions.busy || key.trim() === ''}
              className="legal-btn-primary gap-1.5 disabled:opacity-50"
            >
              <Save className="w-4 h-4" aria-hidden="true" />
              {t('settings.providers.saveKey')}
            </button>
            {provider.key_configured && (
              <button
                type="button"
                onClick={() => setConfirmRemove(true)}
                disabled={actions.busy}
                className="legal-btn-secondary gap-1.5 disabled:opacity-50"
              >
                <Trash2 className="w-4 h-4" aria-hidden="true" />
                {t('settings.providers.removeKey')}
              </button>
            )}
          </div>
        </div>
      )}

      {actions.error != null && <ErrorNotice error={actions.error} />}

      <ConfirmDialog
        open={confirmRemove}
        title={t('settings.providers.removeTitle', { provider: provider.id })}
        onCancel={() => setConfirmRemove(false)}
        onConfirm={() => void removeKey()}
        confirmLabel={t('settings.providers.removeKey')}
        busy={actions.pending === 'remove'}
      >
        <p className="text-sm text-gray-300">
          {t('settings.providers.removeBody', { provider: provider.id })}
        </p>
      </ConfirmDialog>
    </div>
  );
}
