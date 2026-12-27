// Browser storage left by earlier GUI versions. Two jobs remain: scrubbing
// plaintext API keys when the page loads, and the scoped "reset browser data"
// action in Settings. Only Legal Council keys are ever touched; nothing is
// exported or imported any more (the server is the store).

/** Zustand persist key for UI preferences written by this version. */
export const UI_STORAGE_KEY = 'legal-council-ui';
/** Legacy demo state (cases, documents, runs, insights, language, ...). */
export const LEGACY_STORAGE_KEY = 'legal-council-storage';
/** Legacy corpus path setting. */
const CORPUS_PATH_KEY = 'legal-council-corpusPath';
/** Legacy plaintext provider key written by early Settings versions. */
export const LEGACY_API_KEY_KEY = 'legal-council-apiKey';
/** Obsolete banner version marker. */
const BANNER_VERSION_KEY = 'legal-council-banner-version';
/** Legacy dossier text, one key per case: `dossier-<caseId>`. */
const DOSSIER_KEY_PREFIX = 'dossier-';

const RESET_EXACT_KEYS = new Set<string>([
  UI_STORAGE_KEY,
  LEGACY_STORAGE_KEY,
  CORPUS_PATH_KEY,
  LEGACY_API_KEY_KEY,
  BANNER_VERSION_KEY,
]);

/** Minimal read/write view of localStorage (no `clear`, by design). */
export interface KeyValueStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Object keys whose values are secrets and must never be kept. */
const SECRET_KEY_PATTERN = /^(api[-_]?key|api[-_]?token|token|secret|password|authorization)$/i;

export function getBrowserStorage(): KeyValueStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export function listStorageKeys(storage: KeyValueStorage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key !== null) keys.push(key);
  }
  return keys;
}

function isDossierKey(key: string): boolean {
  return key.startsWith(DOSSIER_KEY_PREFIX);
}

/** Keys removed by "Reset browser data". Exact Legal Council keys plus dossier-* only. */
export function selectResetKeys(keys: readonly string[]): string[] {
  return keys.filter((key) => RESET_EXACT_KEYS.has(key) || isDossierKey(key));
}

/** Recursively removes secret-looking fields. Returns a new value; the input is not changed. */
function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      if (SECRET_KEY_PATTERN.test(key)) continue;
      out[key] = stripSecrets(inner);
    }
    return out;
  }
  return value;
}

/**
 * Removes the legacy API key entry and strips secret fields from the legacy
 * demo blob. Demo data is kept; only secrets go.
 */
export function scrubLegacyApiKeys(storage: KeyValueStorage | undefined): void {
  if (!storage) return;
  try {
    if (storage.getItem(LEGACY_API_KEY_KEY) !== null) storage.removeItem(LEGACY_API_KEY_KEY);
    const raw = storage.getItem(LEGACY_STORAGE_KEY);
    if (raw === null) return;
    const cleaned = JSON.stringify(stripSecrets(JSON.parse(raw)));
    if (cleaned !== raw) storage.setItem(LEGACY_STORAGE_KEY, cleaned);
  } catch {
    // Unreadable legacy state is left as it is; Settings offers reset.
  }
}

/** Removes only the Legal Council keys selected by selectResetKeys. Returns the removed keys. */
export function resetBrowserData(storage: KeyValueStorage): string[] {
  const removed = selectResetKeys(listStorageKeys(storage));
  for (const key of removed) storage.removeItem(key);
  return removed;
}
