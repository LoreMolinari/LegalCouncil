// The GUI cannot import the core package, so its copy of the run providers is checked here.
// If the launcher accepts a provider that the GUI does not offer (or the reverse), this fails.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LAUNCH_PROVIDERS } from '../../src/services/credentials.js';

describe('GUI run providers', () => {
  it('match the providers the launcher accepts', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../gui/src/lib/api-types.ts', import.meta.url)),
      'utf8',
    );
    const match = source.match(/export const RUN_PROVIDERS = \[([^\]]*)\]/);
    expect(match).not.toBeNull();
    const gui = match![1]
      .split(',')
      .map((s) => s.trim().replace(/['"]/g, ''))
      .filter(Boolean);
    expect([...gui].sort()).toEqual([...LAUNCH_PROVIDERS].sort());
  });
});
