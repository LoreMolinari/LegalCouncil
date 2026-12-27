import type { ReactNode, RefObject } from 'react';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import { AlertTriangle, CheckCircle2, Clock, Loader2, Scale, Square, XCircle } from 'lucide-react';
import type { TFunction } from 'i18next';
import { ApiError } from '@/lib/api';
import type { RunStatus } from '@/lib/api';

/** Title, recovery text and detail for an error, in the current language. */
export function describeError(
  error: unknown,
  t: TFunction,
): {
  title: string;
  recovery?: string;
  detail?: string;
  needsSettings: boolean;
  retryable: boolean;
} {
  if (error instanceof ApiError) {
    if (error.kind === 'unavailable') {
      return {
        title: t('connection.unavailable'),
        recovery: t('connection.recoveryUnavailable'),
        needsSettings: false,
        retryable: true,
      };
    }
    if (error.kind === 'token_missing') {
      return {
        title: t('connection.token_missing'),
        recovery: t('connection.recoveryToken'),
        needsSettings: true,
        retryable: false,
      };
    }
    if (error.status === 401) {
      return {
        title: t('errors.unauthorized'),
        recovery: t('connection.recoveryUnauthorized'),
        needsSettings: true,
        retryable: false,
      };
    }
    const message = error.message && error.message !== error.code ? error.message : undefined;
    return {
      title: t(`errors.codes.${error.code}`, { defaultValue: t('errors.generic') }),
      detail: message ? t('errors.detail', { message }) : undefined,
      needsSettings: false,
      retryable: error.status >= 500,
    };
  }
  return {
    title: t('errors.generic'),
    detail: error instanceof Error ? error.message : undefined,
    needsSettings: false,
    retryable: true,
  };
}

/** Accessible error region with the recovery action. Keeps the user's input elsewhere in the form. */
export function ErrorNotice({
  error,
  onRetry,
  title,
  className = '',
}: {
  error: unknown;
  onRetry?: () => void;
  /** Optional lead-in naming the failed action, for example "Upload failed for file.pdf". */
  title?: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  if (!error) return null;
  const info = describeError(error, t);
  return (
    <div
      role="alert"
      className={`flex items-start gap-2 p-3 rounded-lg bg-accent-danger/10 border border-accent-danger/20 text-sm ${className}`}
    >
      <XCircle className="w-4 h-4 mt-0.5 flex-shrink-0 text-accent-danger" aria-hidden="true" />
      <div className="space-y-1 min-w-0">
        {title && <p className="text-xs text-gray-300">{title}</p>}
        <p className="font-medium text-accent-danger">{info.title}</p>
        {info.recovery && <p className="text-xs text-gray-300">{info.recovery}</p>}
        {info.detail && <p className="text-xs text-gray-400 break-words">{info.detail}</p>}
        {(info.retryable && onRetry) || info.needsSettings ? (
          <div className="flex gap-2 pt-1">
            {info.retryable && onRetry && (
              <button
                type="button"
                onClick={onRetry}
                className="legal-btn-secondary px-3 py-1 text-xs"
              >
                {t('common.retry')}
              </button>
            )}
            {info.needsSettings && (
              <button
                type="button"
                onClick={() => navigate('/settings')}
                className="legal-btn-secondary px-3 py-1 text-xs"
              >
                {t('connection.action')}
              </button>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Confirmation dialog: focus starts on Cancel, Escape closes, focus returns to the trigger. */
export function ConfirmDialog({
  open,
  title,
  onCancel,
  onConfirm,
  confirmLabel,
  confirmDisabled = false,
  busy = false,
  children,
}: {
  open: boolean;
  title: string;
  onCancel: () => void;
  onConfirm: () => void;
  confirmLabel: string;
  confirmDisabled?: boolean;
  busy?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      initialFocus={cancelRef as RefObject<HTMLElement>}
      className="fixed inset-0 z-[90] flex items-center justify-center p-4"
    >
      <div className="fixed inset-0 bg-black/70" aria-hidden="true" />
      <DialogPanel className="relative bg-dark-surface border border-dark-border rounded-xl shadow-2xl max-w-md w-full p-6 space-y-4">
        <DialogTitle className="text-lg font-semibold text-gray-100">{title}</DialogTitle>
        <div className="text-sm text-gray-300 space-y-3">{children}</div>
        <div className="flex justify-end gap-3 pt-2">
          <button ref={cancelRef} type="button" onClick={onCancel} className="legal-btn-secondary">
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={confirmDisabled || busy}
            className="legal-btn-danger disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {confirmLabel}
          </button>
        </div>
      </DialogPanel>
    </Dialog>
  );
}

const STATUS_ICON: Record<RunStatus | 'stopping', typeof Clock> = {
  pending: Clock,
  running: Loader2,
  stopping: Loader2,
  completed: CheckCircle2,
  stopped_at_cap: AlertTriangle,
  stopped: Square,
  errored: XCircle,
};

const STATUS_TONE: Record<RunStatus | 'stopping', string> = {
  pending: 'bg-gray-700/60 text-gray-300',
  running: 'bg-accent-warning/10 text-accent-warning',
  stopping: 'bg-accent-warning/10 text-accent-warning',
  completed: 'bg-accent-success/10 text-accent-success',
  stopped_at_cap: 'bg-accent-warning/10 text-accent-warning',
  stopped: 'bg-gray-700/60 text-gray-300',
  errored: 'bg-accent-danger/10 text-accent-danger',
};

/** Run status as text plus icon. Colour is never the only signal. */
export function StatusBadge({
  status,
  stopping = false,
}: {
  status: RunStatus;
  stopping?: boolean;
}) {
  const { t } = useTranslation();
  const key = stopping && status === 'running' ? 'stopping' : status;
  const Icon = STATUS_ICON[key];
  const spin = key === 'running' || key === 'stopping';
  return (
    <span className={`legal-badge gap-1 ${STATUS_TONE[key]}`}>
      <Icon className={`w-3 h-3 ${spin ? 'animate-spin' : ''}`} aria-hidden="true" />
      {t(`runs.status.${key}`)}
    </span>
  );
}

export function SimulatedNotice({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <div className={`simulated-label ${className}`}>
      <Scale className="w-3.5 h-3.5" aria-hidden="true" />
      {t('common.simulatedLabel')}
    </div>
  );
}

/** Polite live region for loading or progress text. */
export function LoadingText({ label }: { label: string }) {
  return (
    <p role="status" aria-live="polite" className="flex items-center gap-2 text-xs text-gray-400">
      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
      {label}
    </p>
  );
}

export function EmptyState({
  icon,
  message,
  action,
}: {
  icon: ReactNode;
  message: string;
  action?: ReactNode;
}) {
  return (
    <div className="legal-card flex flex-col items-center justify-center py-12 text-center">
      <div className="text-gray-600 mb-3" aria-hidden="true">
        {icon}
      </div>
      <p className="text-sm text-gray-400">{message}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function FieldError({ id, message }: { id: string; message?: string | null }) {
  if (!message) return null;
  return (
    <p id={id} className="text-xs text-accent-danger break-words">
      {message}
    </p>
  );
}

/** One line shown wherever money figures appear. Figures are estimates, not charges. */
export function EstimateNotice({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  return <p className={`text-xs text-gray-500 ${className}`}>{t('common.estimateNotice')}</p>;
}
