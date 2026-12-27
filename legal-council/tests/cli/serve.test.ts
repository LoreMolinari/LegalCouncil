import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { makeTempHome, ndjsonEvents, runCli, stderrText } from '../helpers/cli-contract.js';

const homes: string[] = [];
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

describe('lc serve --allow-origin validation', () => {
  it.each(['*', 'localhost:3000', 'http://localhost:3000/'])(
    'refuses %j before the token, the database and crash recovery',
    async (origin) => {
      const home = makeTempHome('lc-serve-origin-');
      homes.push(home);
      const result = await runCli(
        ['--yes', '--ndjson', 'serve', '--no-gui', '--port', '0', '--allow-origin', origin],
        { home, timeoutMs: 30_000 },
      );
      expect(result.status).toBe(1);
      expect(stderrText(result)).toMatch(/Invalid allowed origin \(--allow-origin\)/);
      expect(ndjsonEvents(result).map((event) => event.type)).toContain('cli_error');
      // serve creates the token first, then opens the database and recovers runs; no token
      // means none of them ran. (The global disclaimer hook may already have read its state.)
      expect(existsSync(join(home, '.legal-council', 'api-token'))).toBe(false);
    },
  );
});
