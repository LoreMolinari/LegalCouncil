import { describe, expect, it, vi } from 'vitest';
import { extractApiToken, forgetGuiKey, readDevToken } from './token';

const TOKEN = 'a1'.repeat(32);

describe('extractApiToken', () => {
  it('accepts the token on its own, with surrounding whitespace', () => {
    expect(extractApiToken(`  ${TOKEN}\n`)).toBe(TOKEN);
  });

  it('takes the token out of text copied with it', () => {
    expect(extractApiToken(`Bearer ${TOKEN}\nLingua`)).toBe(TOKEN);
  });

  it('lowercases an upper-case token so it matches the server', () => {
    expect(extractApiToken(TOKEN.toUpperCase())).toBe(TOKEN);
  });

  it('finds no token in page text', () => {
    expect(extractApiToken('Indirizzo del server:\n/api/v1\n\nLingua')).toBeNull();
  });

  it('does not take a longer hex string for a token', () => {
    expect(extractApiToken('a'.repeat(65))).toBeNull();
  });
});

/** Stands in for the one part of fetch that readDevToken uses. */
const asFetch = (impl: () => Promise<unknown>): typeof fetch => impl as unknown as typeof fetch;

/** Stands in for window.sessionStorage. */
function memoryStorage(entries: Record<string, string> = {}) {
  const items = new Map(Object.entries(entries));
  return {
    items,
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => void items.set(name, value),
    removeItem: (name: string) => void items.delete(name),
  };
}

/** A page whose address is `pathname + search + hash`, with its tab's sessionStorage. */
function linkPage(hash: string, pathname = '/', search = '', storage = memoryStorage()) {
  return {
    location: { hash, pathname, search },
    history: { state: { idx: 0 }, replaceState: vi.fn() },
    sessionStorage: storage,
  };
}

const okFetch = () => vi.fn(async () => ({ ok: true, json: async () => ({ token: TOKEN }) }));
const postOf = (key: string) => ({
  method: 'POST',
  headers: { accept: 'application/json', 'content-type': 'application/json' },
  body: JSON.stringify({ key }),
});

describe('readDevToken', () => {
  it('trades the key from the GUI link for the token, then drops the key from the address', async () => {
    const fetchImpl = okFetch();
    const page = linkPage('#key=k3y', '/cases/7', '?tab=simulation');
    await expect(readDevToken(asFetch(fetchImpl), page)).resolves.toBe(TOKEN);
    expect(fetchImpl).toHaveBeenCalledWith('/__local-token', postOf('k3y'));
    expect(page.history.replaceState).toHaveBeenCalledWith(
      { idx: 0 },
      '',
      '/cases/7?tab=simulation',
    );
  });

  it('keeps the key, never the token, in sessionStorage and posts it again after a reload', async () => {
    const storage = memoryStorage();
    await readDevToken(asFetch(okFetch()), linkPage('#key=k3y', '/', '', storage));
    expect([...storage.items.values()]).toEqual(['k3y']);

    const fetchImpl = okFetch();
    const reloaded = linkPage('', '/cases/7', '', storage);
    await expect(readDevToken(asFetch(fetchImpl), reloaded)).resolves.toBe(TOKEN);
    expect(fetchImpl).toHaveBeenCalledWith('/__local-token', postOf('k3y'));
    expect(reloaded.history.replaceState).not.toHaveBeenCalled();
  });

  it('asks for nothing when neither the address nor the tab holds a key', async () => {
    const fetchImpl = okFetch();
    await expect(readDevToken(asFetch(fetchImpl), linkPage('#section'))).resolves.toBeNull();
    await expect(readDevToken(asFetch(fetchImpl), undefined)).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('forgets the stored key when the server refuses it', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 403, json: async () => null }));
    const page = linkPage('#key=wrong');
    await expect(readDevToken(asFetch(fetchImpl), page)).resolves.toBeNull();
    expect(page.history.replaceState).toHaveBeenCalledWith({ idx: 0 }, '', '/');
    expect(page.sessionStorage.items.size).toBe(0);
  });

  it.each([400, 413])(
    'forgets the stored key when the server rejects it with %i',
    async (status) => {
      const fetchImpl = vi.fn(async () => ({ ok: false, status, json: async () => null }));
      const page = linkPage(
        '',
        '/',
        '',
        memoryStorage({ 'legal-council.gui-key': 'k'.repeat(2048) }),
      );
      await expect(readDevToken(asFetch(fetchImpl), page)).resolves.toBeNull();
      expect(page.sessionStorage.items.size).toBe(0);
    },
  );

  it('keeps the stored key when the server fails with a 5xx', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 503, json: async () => null }));
    const page = linkPage('', '/', '', memoryStorage({ 'legal-council.gui-key': 'k3y' }));
    await expect(readDevToken(asFetch(fetchImpl), page)).resolves.toBeNull();
    expect(page.sessionStorage.getItem('legal-council.gui-key')).toBe('k3y');
  });

  it('keeps the stored key when the server is only unreachable', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    });
    const page = linkPage('', '/', '', memoryStorage({ 'legal-council.gui-key': 'k3y' }));
    await expect(readDevToken(asFetch(fetchImpl), page)).resolves.toBeNull();
    expect(page.sessionStorage.getItem('legal-council.gui-key')).toBe('k3y');
  });

  it('returns null when the answer is not a token', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ token: 'not-a-token' }),
    }));
    await expect(readDevToken(asFetch(fetchImpl), linkPage('#key=k3y'))).resolves.toBeNull();
  });
});

describe('forgetGuiKey', () => {
  it('removes the stored key so the next load asks for nothing', async () => {
    const page = linkPage('', '/', '', memoryStorage({ 'legal-council.gui-key': 'k3y' }));
    forgetGuiKey(page);
    const fetchImpl = okFetch();
    await expect(readDevToken(asFetch(fetchImpl), page)).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
