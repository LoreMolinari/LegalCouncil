import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import { api, ApiError } from '@/lib/api';
import { setPolledRun } from './useRunPolling';
import { useAsyncAction } from './useAsyncAction';

/**
 * Launch, resume and stop for one run. `stopping` covers the gap between the stop request and the
 * terminal status the poll reports; it clears once the run is terminal.
 */
export function useRunActions(runId: string, terminal: boolean, onRunsChanged: () => void) {
  const { t } = useTranslation();
  const [stopRequested, setStopRequested] = useState(false);
  const action = useAsyncAction<'launch' | 'stop'>();

  useEffect(() => {
    if (terminal) setStopRequested(false);
  }, [terminal]);

  /**
   * Launch for the destination the user confirmed. `onDestinationChanged` runs when the server
   * refuses because the settings now select another one.
   */
  const launch = (
    expected: Parameters<typeof api.launchRun>[1],
    onDestinationChanged: () => void = () => {},
  ) =>
    action.run(async () => {
      try {
        setPolledRun(runId, await api.launchRun(runId, expected));
      } catch (err) {
        if (err instanceof ApiError && err.code === 'confirmation_required') onDestinationChanged();
        throw err;
      }
      toast.success(t('runs.detail.launched'));
      onRunsChanged();
    }, 'launch');

  const stop = () =>
    action.run(async () => {
      await api.stopRun(runId);
      setStopRequested(true);
      toast(t('runs.detail.stopRequested'));
    }, 'stop');

  return { action, launch, stop, stopping: stopRequested && !terminal };
}
