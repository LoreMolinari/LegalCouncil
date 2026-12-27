import { ApiError, api, type ApiClient } from './api';
import { useStore, type ConnectionState } from './store';
import { forgetGuiKey, readDevToken } from './token';

/** Maps a failed API call to the connection state shown to the user. */
export function connectionStateFromError(err: unknown): ConnectionState {
  if (err instanceof ApiError) {
    if (err.kind === 'unavailable') return 'unavailable';
    if (err.kind === 'token_missing') return 'token_missing';
    if (err.status === 401) return 'unauthorized';
  }
  return 'error';
}

/**
 * Checks the server and the token. /health needs no token. An authorised call
 * (/settings) confirms the token is accepted. Stores the app version from /health.
 */
export async function checkConnection(
  client: Pick<ApiClient, 'health' | 'getSettings'>,
  token: string | null,
): Promise<ConnectionState> {
  try {
    const health = await client.health();
    useStore.getState().setAppVersion(health.version ?? '');
  } catch (err) {
    return connectionStateFromError(err);
  }
  if (!token || !token.trim()) return 'token_missing';
  try {
    await client.getSettings();
    return 'connected';
  } catch (err) {
    return connectionStateFromError(err);
  }
}

/** Re-checks the connection and stores the result. Safe to call at any time. */
export async function refreshConnection(): Promise<ConnectionState> {
  useStore.getState().setConnection('checking');
  const state = await checkConnection(api, useStore.getState().apiToken);
  useStore.getState().setConnection(state);
  return state;
}

/** The dev token is looked up at most once per page load, so "Forget token" sticks until a reload. */
let devTokenLookup: Promise<boolean> | undefined;

/**
 * Adopts the token provided by the local GUI server or Vite. Concurrent callers
 * share the lookup; a token entered while it is in flight is never replaced.
 * Once the token is adopted, forgetting it also drops the tab's stored GUI key, so a
 * reload does not fetch the token again.
 */
export function adoptDevToken(): Promise<boolean> {
  if (!devTokenLookup) {
    devTokenLookup = (async () => {
      if (useStore.getState().apiToken.trim()) return false;
      const token = await readDevToken();
      if (!token || useStore.getState().apiToken.trim()) return false;
      useStore.getState().setApiToken(token);
      const unsubscribe = useStore.subscribe((state) => {
        if (state.apiToken) return;
        forgetGuiKey();
        unsubscribe();
      });
      return true;
    })();
  }
  return devTokenLookup;
}
