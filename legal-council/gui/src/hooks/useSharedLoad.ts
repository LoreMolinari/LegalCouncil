import { useCallback, useEffect, useRef } from 'react';
import {
  sharedRead,
  storeShared,
  forgetShared,
  refreshShared,
  subscribeShared,
} from '@/lib/shared-reads';
import { useStore } from '@/lib/store';
import { useLoad, type LoadState } from './useLoad';

/**
 * useLoad over the session cache: screens that show the same data share one read. setData writes
 * the cache through and every mounted useSharedLoad of the same name shows the new value. reload()
 * goes to the server and publishes the answer the same way. Pass a null name to skip loading. A new API token clears the cache, so the
 * token is a load dependency: mounted screens read again.
 */
export function useSharedLoad<T>(name: string | null, load: () => Promise<T>): LoadState<T> {
  const key = name === null ? null : `${name}@session`;
  const apiToken = useStore((s) => s.apiToken);
  const base = useLoad<T>(key === null ? null : () => sharedRead(key, load), [key, apiToken]);
  const { setData: baseSetData, reload: baseReload } = base;
  // useLoad's setData changes identity on every render; a ref keeps one subscription per key.
  const setLocal = useRef(baseSetData);
  setLocal.current = baseSetData;
  useEffect(() => {
    if (key === null) return;
    return subscribeShared<T>(key, (value) => setLocal.current(value));
  }, [key]);
  const setData = useCallback(
    (data: T) => {
      if (key === null) baseSetData(data);
      else storeShared(key, data);
    },
    [key, baseSetData],
  );
  const latestLoad = useRef(load);
  latestLoad.current = load;
  const reload = useCallback(() => {
    if (key === null || name === null) {
      baseReload();
      return;
    }
    forgetShared(name);
    // baseReload then picks up this same read from the cache.
    void refreshShared(key, latestLoad.current);
    baseReload();
  }, [key, name, baseReload]);
  return { ...base, setData, reload };
}
