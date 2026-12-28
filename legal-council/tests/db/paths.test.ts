import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiTokenPath, dataDir } from '../../src/db/paths.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('data folder', () => {
  it.each(['relative/home', '.', '-x'])('refuses the relative home folder %j', (home) => {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    expect(() => dataDir()).toThrow(/absolute/);
    expect(() => apiTokenPath()).toThrow(/absolute/);
  });
});
