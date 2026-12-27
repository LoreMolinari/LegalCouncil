import { defineConfig } from 'vitest/config';
import path from 'path';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  test: {
    globals: true,
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    // Build the compiled CLI once, before any test file can spawn it (see the file).
    globalSetup: ['tests/global-setup.ts'],
    // The global setup may compile TypeScript on a cold checkout.
    hookTimeout: 120_000,
    // Many tests spawn the compiled CLI or vite-node workers; with every fork busy, a spawn can
    // take seconds, so the 5 s default fails passing tests. Only a failing test waits this long.
    testTimeout: 30_000,
    environment: 'node',
    // `npm run test:coverage`. Floors sit at or just below the levels vitest 4 measured when they
    // were set. Vitest 4 counts v8 coverage against the source AST, so the same code and tests that
    // measured 86.3% lines / 92.6% functions under vitest 2 measure 81.7% / 84.9% here; the floors
    // were re-set for that change in counting, not for lost coverage.
    // Raise a floor when coverage rises; do not lower one to make a change pass. src/cli is low
    // because most CLI tests spawn the compiled dist/cli, which in-process v8 coverage cannot see.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      thresholds: {
        lines: 81,
        statements: 80,
        functions: 84,
        branches: 81,
        'src/api/**': { lines: 89, statements: 88, functions: 93, branches: 83 },
        'src/cli/**': { lines: 11, statements: 11, functions: 14, branches: 12 },
        'src/core/**': { lines: 90, statements: 90, functions: 90, branches: 76 },
        'src/db/**': { lines: 95, statements: 93, functions: 97, branches: 90 },
        'src/engine/**': { lines: 94, statements: 93, functions: 96, branches: 90 },
        'src/services/**': { lines: 76, statements: 74, functions: 76, branches: 73 },
        'src/types/**': { lines: 94, statements: 91, functions: 96, branches: 92 },
      },
    },
  },
  server: {
    fs: {
      allow: [path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'src')],
    },
  },
});
