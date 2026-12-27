import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { makeTempHome, ndjsonEvents, runCli } from '../helpers/cli-contract.js';

const homes: string[] = [];
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

function freshHome(): string {
  const home = makeTempHome('lc-disclaimer-hook-');
  homes.push(home);
  return home;
}

async function disclaimerEvent(home: string): Promise<Record<string, unknown> | undefined> {
  const result = await runCli(['--ndjson', 'version'], { home });
  expect(result.status, result.stderr).toBe(0);
  return ndjsonEvents(result).find((event) => event.type === 'disclaimer_shown')?.payload;
}

describe('the global disclaimer hook', () => {
  it('shows the full disclaimer again after the default provider changes', async () => {
    const home = freshHome();
    expect((await disclaimerEvent(home))?.shown).toBe(true);
    expect((await disclaimerEvent(home))?.shown).toBe(false);

    const set = await runCli(['--yes', 'config', 'set', 'default_provider', 'mock'], { home });
    expect(set.status, set.stderr).toBe(0);
    expect(await disclaimerEvent(home)).toMatchObject({ provider: 'mock', shown: true });
    expect((await disclaimerEvent(home))?.shown).toBe(false);
  });

  it('does not open the database for lc room', async () => {
    const home = freshHome();
    const result = await runCli(['room', 'attach', 'some-run', '--api', '127.0.0.1:1'], { home });
    expect(result.status).not.toBe(0);
    expect(existsSync(join(home, '.legal-council', 'legal-council.db'))).toBe(false);
  });
});
