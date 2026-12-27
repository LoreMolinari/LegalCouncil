import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import { getBrowserStorage, scrubLegacyApiKeys, UI_STORAGE_KEY } from './browser-storage';
import type { ReportLanguage } from './api-types';

export type Language = ReportLanguage;

// Used only when localStorage is unavailable (for example in some private modes).
const memory = new Map<string, string>();
const memoryStorage: StateStorage = {
  getItem: (key) => memory.get(key) ?? null,
  setItem: (key, value) => {
    memory.set(key, value);
  },
  removeItem: (key) => {
    memory.delete(key);
  },
};

/**
 * Connection to the local API, as last checked.
 * - checking: a check is in progress
 * - connected: /health and an authorised /settings call succeeded
 * - token_missing: no token has been entered in this session
 * - unauthorized: the token was rejected (401)
 * - unavailable: the server is not reachable (run `lc serve`)
 * - error: the server answered with an unexpected error
 */
export type ConnectionState =
  'unknown' | 'checking' | 'connected' | 'token_missing' | 'unauthorized' | 'unavailable' | 'error';

interface UiState {
  // Persisted: non-sensitive UI preferences only.
  language: Language;
  sidebarOpen: boolean;
  disclaimerAcknowledged: boolean;
  setLanguage: (lang: Language) => void;
  toggleSidebar: () => void;
  markDisclaimerAcknowledged: () => void;

  // Not persisted: the API token lives in memory for this page session only.
  apiToken: string;
  setApiToken: (token: string) => void;
  connection: ConnectionState;
  setConnection: (state: ConnectionState) => void;

  // Cached from /health — the app version string (e.g. "0.1.0").
  appVersion: string;
  setAppVersion: (version: string) => void;
}

export const useStore = create<UiState>()(
  persist(
    (set) => ({
      language: 'it',
      sidebarOpen: true,
      disclaimerAcknowledged: false,
      setLanguage: (lang) => set({ language: lang }),
      toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),
      markDisclaimerAcknowledged: () => set({ disclaimerAcknowledged: true }),

      apiToken: '',
      setApiToken: (token) => set({ apiToken: token.trim() }),
      connection: 'unknown',
      setConnection: (state) => set({ connection: state }),
      appVersion: '',
      setAppVersion: (version) => set({ appVersion: version }),
    }),
    {
      name: UI_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => getBrowserStorage() ?? memoryStorage),
      partialize: (state) => ({
        language: state.language,
        sidebarOpen: state.sidebarOpen,
        disclaimerAcknowledged: state.disclaimerAcknowledged,
      }),
      onRehydrateStorage: () => () => {
        // Remove API keys written by earlier GUI versions. Demo data is kept
        // until the user exports or resets it (see Settings).
        scrubLegacyApiKeys(getBrowserStorage());
      },
    },
  ),
);
