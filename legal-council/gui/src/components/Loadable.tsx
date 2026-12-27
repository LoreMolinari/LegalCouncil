import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { LoadState } from '@/hooks/useLoad';
import { ErrorNotice, LoadingText } from './ui';

/**
 * Renders one load. Data on screen stays visible while a later reload runs or fails, unless
 * `errorFirst` is set (then the error replaces the data, as the list screens always did). Without
 * data: the error with retry, then a loading line, then the `empty` fallback.
 */
export function Loadable<T>({
  state,
  children,
  empty = null,
  errorFirst = false,
}: {
  state: LoadState<T>;
  children: (data: T) => ReactNode;
  empty?: ReactNode;
  errorFirst?: boolean;
}) {
  const { t } = useTranslation();
  const hasError = state.error != null;
  if (hasError && (errorFirst || state.data === undefined)) {
    return <ErrorNotice error={state.error} onRetry={state.reload} />;
  }
  if (state.data !== undefined) return <>{children(state.data)}</>;
  return state.loading ? <LoadingText label={t('common.loading')} /> : <>{empty}</>;
}
