import { useCallback, useEffect, useRef, useState } from 'react';

export interface LoadState<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  /** Re-runs the loader. The previous data stays visible until the new result arrives. */
  reload: () => void;
  /** Replaces the local copy, for example after a successful write. */
  setData: (data: T) => void;
}

/**
 * Runs an async loader when `deps` change and when reload() is called. Results
 * from a superseded run are ignored. Pass `null` to skip loading.
 */
export function useLoad<T>(
  load: (() => Promise<T>) | null,
  deps: readonly unknown[],
): LoadState<T> {
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<{
    data: T | undefined;
    error: unknown;
    loading: boolean;
    deps: readonly unknown[];
  }>({ data: undefined, error: null, loading: load !== null, deps });
  const sameDeps = (left: readonly unknown[], right: readonly unknown[]) =>
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  const current = sameDeps(state.deps, deps)
    ? state
    : { data: undefined, error: null, loading: load !== null, deps };

  useEffect(() => {
    if (!load) {
      setState({ data: undefined, error: null, loading: false, deps });
      return;
    }
    let active = true;
    setState((prev) =>
      sameDeps(prev.deps, deps)
        ? { ...prev, loading: true }
        : { data: undefined, error: null, loading: true, deps },
    );
    load()
      .then((data) => {
        if (active) setState({ data, error: null, loading: false, deps });
      })
      .catch((error: unknown) => {
        if (active)
          setState((prev) => ({
            data: sameDeps(prev.deps, deps) ? prev.data : undefined,
            error,
            loading: false,
            deps,
          }));
      });
    return () => {
      active = false;
    };
    // The loader is re-created on each render; callers list their inputs in deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, ...deps]);

  const depsRef = useRef(deps);
  depsRef.current = deps;
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  const setData = useCallback(
    (data: T) => setState({ data, error: null, loading: false, deps: depsRef.current }),
    [],
  );

  return { data: current.data, error: current.error, loading: current.loading, reload, setData };
}
