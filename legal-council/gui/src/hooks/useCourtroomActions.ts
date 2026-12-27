import { useEffect, useState } from 'react';
import { api, isTerminalRunStatus, type RunStatus } from '@/lib/api';
import { useAsyncAction } from './useAsyncAction';

/**
 * Stop for the courtroom view. `stopRequested` holds from a successful stop request until the
 * poll reports a terminal status; `stopping` also covers the request in flight. A failed request
 * leaves `stopError` set and the Stop button available again.
 */
export function useCourtroomActions(
  runId: string,
  canStop: boolean,
  run: { id: string; status: RunStatus } | null,
) {
  const [stopRequested, setStopRequested] = useState(false);
  const action = useAsyncAction();
  const terminal = run !== null && isTerminalRunStatus(run.status);

  useEffect(() => {
    if (terminal) setStopRequested(false);
  }, [terminal]);

  const stop = async () => {
    if (!canStop || !run || action.busy || stopRequested) return;
    await action.run(async () => {
      await api.stopRun(runId);
      setStopRequested(true);
    });
  };

  const requested = stopRequested && !terminal;
  return {
    stopping: action.busy || requested,
    stopRequested: requested,
    stopError: action.error,
    stop,
  };
}
