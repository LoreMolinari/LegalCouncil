import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore, type ConnectionState } from '@/lib/store';
import { API_BASE_URL } from '@/lib/api';
import { refreshConnection } from '@/lib/connection';
import { extractApiToken, forgetGuiKey } from '@/lib/token';
import { FieldError } from '@/components/ui';
import { Key, RefreshCw, Save, Server, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';

const CONNECTION_TONE: Record<ConnectionState, string> = {
  unknown: 'text-gray-400',
  checking: 'text-gray-400',
  connected: 'text-accent-success',
  token_missing: 'text-accent-warning',
  unauthorized: 'text-accent-danger',
  unavailable: 'text-accent-danger',
  error: 'text-accent-danger',
};

/** The API token: paste, save, forget, and the connection state it produces. */
export default function ConnectionSection() {
  const { t } = useTranslation();
  const connection = useStore((s) => s.connection);
  const apiToken = useStore((s) => s.apiToken);
  const setApiToken = useStore((s) => s.setApiToken);
  const [tokenDraft, setTokenDraft] = useState('');
  const [tokenError, setTokenError] = useState<string | null>(null);

  const saveToken = async () => {
    // Take the token out of whatever was pasted; text without one is refused here, not sent to the server.
    const token = extractApiToken(tokenDraft);
    if (!token) {
      setTokenError(t('settings.connection.notAToken'));
      return;
    }
    setApiToken(token);
    setTokenDraft('');
    setTokenError(null);
    toast.success(t('settings.connection.saved'));
    await refreshConnection();
  };

  const forgetToken = async () => {
    // Also drop the tab's GUI key, so a reload does not fetch the token again. This covers a token
    // pasted after a failed key exchange, which adoptDevToken does not watch.
    forgetGuiKey();
    setApiToken('');
    setTokenDraft('');
    toast(t('settings.connection.forgotten'));
    await refreshConnection();
  };

  return (
    <section className="legal-card space-y-4" aria-labelledby="connection-title">
      <div className="flex items-center gap-2">
        <Key className="w-5 h-5 text-accent-warning" aria-hidden="true" />
        <h2 id="connection-title" className="text-sm font-semibold text-gray-100">
          {t('settings.connection.title')}
        </h2>
      </div>
      <ConnectionStatus state={connection} />
      <TokenField
        draft={tokenDraft}
        onDraft={(value) => {
          setTokenDraft(value);
          setTokenError(null);
        }}
        error={tokenError}
        onSave={() => void saveToken()}
      />
      <ConnectionActions hasToken={apiToken !== ''} onForget={() => void forgetToken()} />
      <p className="text-xs text-gray-500 flex items-center gap-2">
        <Server className="w-3.5 h-3.5" aria-hidden="true" />
        {t('settings.connection.server')}: <span className="font-mono">{API_BASE_URL}</span>
      </p>
    </section>
  );
}

/** Paste box for the API token. The token is taken out of whatever was pasted. */
function TokenField({
  draft,
  onDraft,
  error,
  onSave,
}: {
  draft: string;
  onDraft: (value: string) => void;
  error: string | null;
  onSave: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5">
      <label htmlFor="api-token" className="text-xs text-gray-400">
        {t('settings.connection.label')}
      </label>
      <div className="flex flex-col sm:flex-row gap-3">
        <input
          id="api-token"
          type="password"
          value={draft}
          onChange={(e) => onDraft(e.target.value)}
          className="legal-input flex-1 font-mono"
          placeholder={t('settings.connection.placeholder')}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error !== null}
          aria-describedby={error ? 'api-token-error' : 'api-token-hint'}
        />
        <button
          type="button"
          onClick={onSave}
          disabled={draft.trim() === ''}
          className="legal-btn-primary gap-1.5 disabled:opacity-50"
        >
          <Save className="w-4 h-4" aria-hidden="true" />
          {t('settings.connection.save')}
        </button>
      </div>
      <p id="api-token-hint" className="text-xs text-gray-500">
        {t('settings.connection.hint')}
      </p>
      <FieldError id="api-token-error" message={error} />
    </div>
  );
}

/** Recheck the connection, and forget the token when one is set. */
function ConnectionActions({ hasToken, onForget }: { hasToken: boolean; onForget: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap gap-3">
      <button
        type="button"
        onClick={() => void refreshConnection()}
        className="legal-btn-secondary gap-1.5"
      >
        <RefreshCw className="w-4 h-4" aria-hidden="true" />
        {t('connection.recheck')}
      </button>
      {hasToken && (
        <button type="button" onClick={onForget} className="legal-btn-secondary gap-1.5">
          <Trash2 className="w-4 h-4" aria-hidden="true" />
          {t('settings.connection.forget')}
        </button>
      )}
    </div>
  );
}

/** Live region with the connection state and, when there is one, what to do about it. */
function ConnectionStatus({ state }: { state: ConnectionState }) {
  const { t } = useTranslation();
  const text: Record<ConnectionState, { label: string; recovery?: string }> = {
    unknown: { label: t('connection.checking') },
    checking: { label: t('connection.checking') },
    connected: { label: t('connection.connected') },
    token_missing: {
      label: t('connection.token_missing'),
      recovery: t('connection.recoveryToken'),
    },
    unauthorized: {
      label: t('connection.unauthorized'),
      recovery: t('connection.recoveryUnauthorized'),
    },
    unavailable: {
      label: t('connection.unavailable'),
      recovery: t('connection.recoveryUnavailable'),
    },
    error: { label: t('connection.error'), recovery: t('connection.recoveryError') },
  };
  return (
    <div role="status" aria-live="polite" className="space-y-1">
      <p className="text-xs text-gray-500">{t('settings.connection.status')}</p>
      <p className={`text-sm font-medium ${CONNECTION_TONE[state]}`}>{text[state].label}</p>
      {text[state].recovery && <p className="text-xs text-gray-400">{text[state].recovery}</p>}
    </div>
  );
}
