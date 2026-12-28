/**
 * The local API token is 32 random bytes written as 64 hex characters (see src/api/auth.ts).
 * Pasted text often carries more than the token, for example a line of the page it was copied
 * from, so the token is taken from the text rather than requiring the whole paste to be it.
 */
const TOKEN_PATTERN = /\b[0-9a-f]{64}\b/i;

/** The token in pasted text, or null when the text contains none. */
export function extractApiToken(text: string): string | null {
  const match = text.match(TOKEN_PATTERN);
  return match ? match[0].toLowerCase() : null;
}

/** The sessionStorage entry that holds the GUI key for this tab. Never the token. */
const GUI_KEY_STORAGE = 'legal-council.gui-key';

/** The parts of `window` that readDevToken reads and changes. */
interface DevTokenPage {
  location: Pick<Location, 'hash' | 'pathname' | 'search'>;
  history: Pick<History, 'state' | 'replaceState'>;
  sessionStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
}

const currentPage = (): DevTokenPage | undefined =>
  typeof window === 'undefined' ? undefined : window;

/** Storage can be disabled or full; the GUI then falls back to the link or a pasted token. */
function storageOp<T>(op: () => T): T | null {
  try {
    return op();
  } catch {
    return null;
  }
}

/** The key from the GUI link, moved out of the address into this tab's sessionStorage. */
function takeGuiKey(page: DevTokenPage): string | null {
  const fromLink = new URLSearchParams(page.location.hash.slice(1)).get('key');
  if (!fromLink) return storageOp(() => page.sessionStorage.getItem(GUI_KEY_STORAGE));
  storageOp(() => page.sessionStorage.setItem(GUI_KEY_STORAGE, fromLink));
  const { pathname, search } = page.location;
  page.history.replaceState(page.history.state, '', `${pathname}${search}`);
  return fromLink;
}

/** Drops the stored GUI key, so the next load connects only through the link or a paste. */
export function forgetGuiKey(page: DevTokenPage | undefined = currentPage()): void {
  if (page) storageOp(() => page.sessionStorage.removeItem(GUI_KEY_STORAGE));
}

/**
 * `lc serve --gui` and the Vite dev server hand the page the API token at /__local-token, so the
 * browser connects by itself with no manual paste. The printed GUI link carries `#key=`; the page
 * moves it out of the address into sessionStorage and POSTs it on this and every later load.
 * sessionStorage is per origin, port included, and per tab, unlike a cookie, which every
 * localhost port would receive. Only the key is stored; the token stays in memory.
 * Returns null on any failure, which leaves the manual flow in place.
 */
export async function readDevToken(
  fetchImpl: typeof fetch = fetch,
  page: DevTokenPage | undefined = currentPage(),
): Promise<string | null> {
  const key = page ? takeGuiKey(page) : null;
  if (!key) return null;
  try {
    const res = await fetchImpl('/__local-token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    // A 4xx means this key will never work (refused, stale or malformed): drop it, so later loads
    // stop sending it. A 5xx or a network error may pass, so the key is kept for those.
    if (res.status >= 400 && res.status < 500) forgetGuiKey(page);
    if (!res.ok) return null;
    const body = (await res.json()) as { token?: unknown };
    return extractApiToken(typeof body.token === 'string' ? body.token : '');
  } catch {
    return null;
  }
}
