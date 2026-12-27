import { useCallback, useState } from 'react';

interface AsyncAction<K extends string> {
  /** True while an action runs. Use it to disable controls. */
  busy: boolean;
  /** Kind of the running action, for labels when one component runs several kinds. */
  pending: K | null;
  /** The last failure. Cleared when the next action starts or on reset(). */
  error: unknown;
  /** Runs one action. Resolves true on success; a failure is kept in `error`, not thrown. */
  run: (action: () => Promise<void>, kind?: K) => Promise<boolean>;
  reset: () => void;
}

/**
 * One busy/error state for a user action. Every form, button or dialog action goes through it, so
 * a failure is shown the same way everywhere (see ErrorNotice).
 */
export function useAsyncAction<K extends string = string>(): AsyncAction<K> {
  const [state, setState] = useState<{ busy: boolean; pending: K | null; error: unknown }>({
    busy: false,
    pending: null,
    error: null,
  });

  const run = useCallback(async (action: () => Promise<void>, kind?: K): Promise<boolean> => {
    setState({ busy: true, pending: kind ?? null, error: null });
    try {
      await action();
      return true;
    } catch (error) {
      setState((prev) => ({ ...prev, error }));
      return false;
    } finally {
      setState((prev) => ({ ...prev, busy: false, pending: null }));
    }
  }, []);

  const reset = useCallback(() => setState((prev) => ({ ...prev, error: null })), []);

  return { busy: state.busy, pending: state.pending, error: state.error, run, reset };
}
