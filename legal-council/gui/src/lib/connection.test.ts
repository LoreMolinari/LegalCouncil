import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiClient } from './api';
import { checkConnection, connectionStateFromError } from './connection';

// The fake only implements the two methods checkConnection uses.
const check = (client: object, token: string | null) =>
  checkConnection(client as Pick<ApiClient, 'health' | 'getSettings'>, token);

function fakeClient(
  overrides: { health?: () => Promise<unknown>; getSettings?: () => Promise<unknown> } = {},
) {
  return {
    health: vi.fn(overrides.health ?? (async () => ({ status: 'ok' }))),
    getSettings: vi.fn(overrides.getSettings ?? (async () => ({}))),
  };
}

describe('connectionStateFromError', () => {
  it('maps the error kinds and 401 to the connection states', () => {
    expect(connectionStateFromError(new ApiError('unavailable', 0, 'unavailable', 'x'))).toBe(
      'unavailable',
    );
    expect(connectionStateFromError(new ApiError('token_missing', 401, 'unauthorized', 'x'))).toBe(
      'token_missing',
    );
    expect(connectionStateFromError(new ApiError('http', 401, 'unauthorized', 'x'))).toBe(
      'unauthorized',
    );
    expect(connectionStateFromError(new ApiError('http', 500, 'internal_error', 'x'))).toBe(
      'error',
    );
    expect(connectionStateFromError(new Error('boom'))).toBe('error');
  });
});

describe('checkConnection', () => {
  it('reports unavailable when the server is not running, without checking the token', async () => {
    const client = fakeClient({
      health: async () => {
        throw new ApiError('unavailable', 0, 'unavailable', 'down');
      },
    });
    await expect(check(client, 'tok')).resolves.toBe('unavailable');
    expect(client.getSettings).not.toHaveBeenCalled();
  });

  it('reports token_missing when the server is up but no token is set', async () => {
    const client = fakeClient();
    await expect(check(client, '')).resolves.toBe('token_missing');
    await expect(check(client, null)).resolves.toBe('token_missing');
    expect(client.getSettings).not.toHaveBeenCalled();
  });

  it('reports unauthorized when the token is rejected', async () => {
    const client = fakeClient({
      getSettings: async () => {
        throw new ApiError('http', 401, 'unauthorized', 'bad token');
      },
    });
    await expect(check(client, 'wrong')).resolves.toBe('unauthorized');
  });

  it('reports connected when /settings accepts the token', async () => {
    await expect(check(fakeClient(), 'good')).resolves.toBe('connected');
  });
});

describe('adoptDevToken', () => {
  const DEV_TOKEN = 'b2'.repeat(32);

  // Fresh modules reset both the store and the once-per-page-load flag.
  async function freshModules() {
    vi.resetModules();
    const { useStore } = await import('./store');
    const { adoptDevToken } = await import('./connection');
    return { useStore, adoptDevToken };
  }

  const okFetch = () => vi.fn(async () => ({ ok: true, json: async () => ({ token: DEV_TOKEN }) }));

  /** A tab that opened the GUI link earlier, so its sessionStorage holds the key. */
  function stubTabWithKey() {
    const items = new Map([['legal-council.gui-key', 'k3y']]);
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', search: '' },
      history: { state: null, replaceState: vi.fn() },
      sessionStorage: {
        getItem: (name: string) => items.get(name) ?? null,
        setItem: (name: string, value: string) => void items.set(name, value),
        removeItem: (name: string) => void items.delete(name),
      },
    });
    return items;
  }

  beforeEach(() => {
    stubTabWithKey();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('forgets the stored GUI key when the user forgets the token', async () => {
    const items = stubTabWithKey();
    vi.stubGlobal('fetch', okFetch());
    const { useStore, adoptDevToken } = await freshModules();
    await expect(adoptDevToken()).resolves.toBe(true);
    expect(items.size).toBe(1);

    useStore.getState().setApiToken('');
    expect(items.size).toBe(0);
  });

  it('adopts the dev token once per page load', async () => {
    const fetchImpl = okFetch();
    vi.stubGlobal('fetch', fetchImpl);
    const { useStore, adoptDevToken } = await freshModules();

    await expect(adoptDevToken()).resolves.toBe(true);
    expect(useStore.getState().apiToken).toBe(DEV_TOKEN);

    await expect(adoptDevToken()).resolves.toBe(true);
    expect(useStore.getState().apiToken).toBe(DEV_TOKEN);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('shares an in-flight lookup and does not overwrite a manually entered token', async () => {
    let complete!: (value: { ok: boolean; json: () => Promise<{ token: string }> }) => void;
    const fetchImpl = vi.fn(
      () =>
        new Promise<{ ok: boolean; json: () => Promise<{ token: string }> }>((resolve) => {
          complete = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchImpl);
    const { useStore, adoptDevToken } = await freshModules();
    const first = adoptDevToken();
    const second = adoptDevToken();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    useStore.getState().setApiToken('user-token');
    complete({ ok: true, json: async () => ({ token: DEV_TOKEN }) });
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(false);
    expect(useStore.getState().apiToken).toBe('user-token');
  });

  it('never replaces a token the user provided', async () => {
    const fetchImpl = okFetch();
    vi.stubGlobal('fetch', fetchImpl);
    const { useStore, adoptDevToken } = await freshModules();
    useStore.getState().setApiToken('user-token');

    await expect(adoptDevToken()).resolves.toBe(false);
    expect(useStore.getState().apiToken).toBe('user-token');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('leaves the store alone when no token endpoint answers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('no dev server');
      }),
    );
    const { useStore, adoptDevToken } = await freshModules();

    await expect(adoptDevToken()).resolves.toBe(false);
    expect(useStore.getState().apiToken).toBe('');
  });
});
