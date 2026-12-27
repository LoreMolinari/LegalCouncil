import { useStore } from './store';

/**
 * Session-wide reads of data many screens show (the server settings, the case list). Each read is
 * made once and kept until it is written through (storeShared) or forgotten (forgetShared). A
 * write reaches every subscriber of the key, so all mounted screens show it. A new API token
 * starts from fresh reads.
 */
const cache = new Map<string, Promise<unknown>>();
const listeners = new Map<string, Set<(value: unknown) => void>>();

useStore.subscribe((state, previous) => {
  if (state.apiToken !== previous.apiToken) cache.clear();
});

/** Returns the cached read, or starts it. A failed read is not kept. */
export function sharedRead<T>(key: string, load: () => Promise<T>): Promise<T> {
  const cached = cache.get(key);
  if (cached) return cached as Promise<T>;
  const started = load();
  cache.set(key, started);
  started.catch(() => {
    if (cache.get(key) === started) cache.delete(key);
  });
  return started;
}

/** Replaces the cached value, for example with the server's answer to a save. */
export function storeShared<T>(key: string, value: T): void {
  cache.set(key, Promise.resolve(value));
  for (const listener of [...(listeners.get(key) ?? [])]) listener(value);
}

/**
 * Reads `key` again from the server and sends the answer to every subscriber. An answer that a
 * later refresh or write has superseded is dropped. Returns the read, so the caller sees its error.
 */
export function refreshShared<T>(key: string, load: () => Promise<T>): Promise<T> {
  cache.delete(key);
  const started = sharedRead(key, load);
  started.then(
    (value) => {
      if (cache.get(key) === started) storeShared(key, value);
    },
    () => {},
  );
  return started;
}

/** Calls `listener` with each value written to `key`. Returns the unsubscribe function. */
export function subscribeShared<T>(key: string, listener: (value: T) => void): () => void {
  const set = listeners.get(key) ?? new Set();
  const entry = listener as (value: unknown) => void;
  set.add(entry);
  listeners.set(key, set);
  return () => {
    set.delete(entry);
    if (set.size === 0 && listeners.get(key) === set) listeners.delete(key);
  };
}

/** Drops every cached read of `name` (any token), so the next read goes to the server. */
export function forgetShared(name: string): void {
  for (const key of cache.keys()) {
    if (key.startsWith(`${name}@`)) cache.delete(key);
  }
}

/** Test helper: empties the session cache. */
export function resetSharedReads(): void {
  cache.clear();
}
