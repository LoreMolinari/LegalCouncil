import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, Routes, Route, useNavigate, useParams } from 'react-router-dom';
import { useStore } from '@/lib/store';
import { adoptDevToken, refreshConnection } from '@/lib/connection';
import DisclaimerBanner from '@/components/DisclaimerBanner';
import DisclaimerFirstLaunch from '@/components/DisclaimerFirstLaunch';
import Layout from '@/components/Layout';
import DashboardPage from '@/pages/DashboardPage';
import CasesPage from '@/pages/CasesPage';
import CaseDetailPage from '@/pages/CaseDetailPage';
import InsightsPage from '@/pages/InsightsPage';
import CourtroomScreen from '@/components/CourtroomScreen';
import SettingsPage from '@/pages/Settings';
import { AlertTriangle } from 'lucide-react';
import { LoadingText } from '@/components/ui';

/**
 * Reads runId from the URL and renders the courtroom screen. The key gives each run a fresh
 * screen, so stop and sub-run state from one run never carries over to the next.
 */
function RoomPage() {
  const { runId } = useParams();
  return <CourtroomScreen key={runId} runId={runId!} />;
}

/** Shown on every page when the API is not connected, with the recovery action. */
function ConnectionBanner() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const connection = useStore((s) => s.connection);
  if (connection === 'connected' || connection === 'unknown' || connection === 'checking')
    return null;
  const message =
    connection === 'unavailable'
      ? t('connection.bannerUnavailable')
      : connection === 'token_missing'
        ? t('connection.bannerToken')
        : connection === 'unauthorized'
          ? t('connection.bannerUnauthorized')
          : t('connection.bannerError');
  return (
    <div
      role="status"
      aria-live="polite"
      className="mb-4 flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg bg-accent-warning/10 border border-accent-warning/30"
    >
      <p className="flex items-start gap-2 text-sm text-gray-200">
        <AlertTriangle
          className="w-4 h-4 mt-0.5 flex-shrink-0 text-accent-warning"
          aria-hidden="true"
        />
        {message}
      </p>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => void refreshConnection()}
          className="legal-btn-secondary px-3 py-1 text-xs"
        >
          {t('connection.recheck')}
        </button>
        <button
          type="button"
          onClick={() => navigate('/settings')}
          className="legal-btn-secondary px-3 py-1 text-xs"
        >
          {t('connection.action')}
        </button>
      </div>
    </div>
  );
}

/** Catches render errors inside route pages so the shell and recovery link stay usable. */
class RouteErrorBoundary extends Component<
  { children: ReactNode; fallbackTitle: string; reloadLabel: string },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error UI is shown below; avoid leaking case text to browser logs.
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div role="alert" className="legal-card max-w-lg mx-auto my-8 space-y-3">
        <p className="text-sm font-medium text-gray-100">{this.props.fallbackTitle}</p>
        <button
          type="button"
          onClick={() => this.setState({ hasError: false })}
          className="legal-btn-secondary px-3 py-1.5 text-xs"
        >
          {this.props.reloadLabel}
        </button>
      </div>
    );
  }
}

function App() {
  const { t } = useTranslation();
  const disclaimerAcknowledged = useStore((s) => s.disclaimerAcknowledged);
  const apiToken = useStore((s) => s.apiToken);
  const [tokenReady, setTokenReady] = useState(false);

  useEffect(() => {
    let active = true;
    void adoptDevToken().finally(() => {
      if (active) setTokenReady(true);
    });
    return () => {
      active = false;
    };
  }, []);

  // Check the API on start, when the token changes, and when the window regains focus.
  useEffect(() => {
    if (!tokenReady) return;
    void refreshConnection();
    const onFocus = () => void refreshConnection();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [apiToken, tokenReady]);

  return (
    <Layout>
      <div className="mb-4">
        <DisclaimerBanner />
      </div>

      <ConnectionBanner />

      {!disclaimerAcknowledged && <DisclaimerFirstLaunch />}

      {tokenReady ? (
        <RouteErrorBoundary fallbackTitle={t('errors.generic')} reloadLabel={t('common.retry')}>
          <Routes>
            <Route path="/" element={<DashboardPage />} />
            <Route path="/cases" element={<CasesPage />} />
            <Route path="/cases/:id" element={<CaseDetailPage />} />
            <Route path="/insights" element={<InsightsPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/room/:runId" element={<RoomPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </RouteErrorBoundary>
      ) : (
        <TokenLoading />
      )}
    </Layout>
  );
}

function TokenLoading() {
  const { t } = useTranslation();
  return <LoadingText label={t('common.loading')} />;
}

export default App;
