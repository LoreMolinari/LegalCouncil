import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LEGACY_API_KEY_KEY, LEGACY_STORAGE_KEY, UI_STORAGE_KEY } from './browser-storage';

/** Minimal localStorage stand-in. Node 24 has no Web Storage by default. */
class MemoryStorage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  key(index: number) {
    return Array.from(this.map.keys())[index] ?? null;
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  clear() {
    this.map.clear();
  }
  values() {
    return Array.from(this.map.values());
  }
}

let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function loadStore() {
  const mod = await import('./store');
  return mod.useStore;
}

describe('legacy cleanup on rehydrate', () => {
  it('removes the legacy legal-council-apiKey entry', async () => {
    storage.setItem(LEGACY_API_KEY_KEY, 'sk-plain-old');
    await loadStore();
    expect(storage.getItem(LEGACY_API_KEY_KEY)).toBeNull();
  });

  it('strips apiKey from the legacy demo blob and keeps the demo data', async () => {
    storage.setItem(
      LEGACY_STORAGE_KEY,
      JSON.stringify({
        state: { cases: [{ id: 'c1' }], apiKey: 'sk-plain-old', language: 'en' },
        version: 2,
      }),
    );
    await loadStore();
    const blob = JSON.parse(storage.getItem(LEGACY_STORAGE_KEY) ?? '{}');
    expect(blob.state.apiKey).toBeUndefined();
    expect(blob.state.cases).toEqual([{ id: 'c1' }]);
    expect(storage.values().join('\n')).not.toContain('sk-plain-old');
  });
});

describe('persisted state', () => {
  it('persists only language, sidebar and disclaimer acknowledgement under the UI key', async () => {
    const useStore = await loadStore();
    useStore.getState().setLanguage('en');
    useStore.getState().toggleSidebar();
    useStore.getState().markDisclaimerAcknowledged();

    const persisted = JSON.parse(storage.getItem(UI_STORAGE_KEY) ?? '{}');
    expect(Object.keys(persisted.state).sort()).toEqual([
      'disclaimerAcknowledged',
      'language',
      'sidebarOpen',
    ]);
    expect(persisted.state).toMatchObject({
      language: 'en',
      sidebarOpen: false,
      disclaimerAcknowledged: true,
    });
  });

  it('never writes the API token to browser storage', async () => {
    const useStore = await loadStore();
    useStore.getState().setApiToken('  secret-token-value  ');
    expect(useStore.getState().apiToken).toBe('secret-token-value');
    expect(storage.values().join('\n')).not.toContain('secret-token-value');
  });

  it('does not write demo cases, documents or runs into the UI store', async () => {
    const useStore = await loadStore();
    useStore.getState().setLanguage('it');
    const persisted = storage.getItem(UI_STORAGE_KEY) ?? '';
    expect(persisted).not.toMatch(/cases|documents|simulations|dossier/);
  });

  it('defaults to Italian and a clean, unconnected state', async () => {
    const useStore = await loadStore();
    expect(useStore.getState()).toMatchObject({
      language: 'it',
      apiToken: '',
      connection: 'unknown',
    });
  });
});
