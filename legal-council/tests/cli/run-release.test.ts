/** `runs release` always asks for the run ID at a terminal; nothing skips that. */

import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  makeTempHome,
  ndjsonEvents,
  REPO_ROOT,
  runCli,
  stderrText,
  stripAnsi,
} from '../helpers/cli-contract.js';

const FAKE_TTY = pathToFileURL(join(REPO_ROOT, 'tests/cli/fixtures/fake-tty.mjs')).href;

let home: string;
let path: string;

beforeEach(() => {
  home = makeTempHome('lc-run-release-');
  mkdirSync(join(home, '.legal-council'));
  path = join(home, '.legal-council', 'legal-council.db');
  const made = spawnSync(
    process.execPath,
    [
      join(REPO_ROOT, 'node_modules/vite-node/vite-node.mjs'),
      join(REPO_ROOT, 'tests/integration/run-release-worker.ts'),
      path,
      'fixture-spent',
    ],
    { encoding: 'utf8' },
  );
  if (made.status !== 0) throw new Error(made.stderr);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

const atTerminal = (input: string, ...args: string[]) =>
  runCli(args, { home, input, env: { NODE_OPTIONS: `--import ${FAKE_TTY}` } });

function rootStatus(): unknown {
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get();
  } finally {
    db.close();
  }
}

describe('lc runs release', () => {
  it('shows the run, cap, spend and warning, and releases when the run ID is typed', async () => {
    const result = await atTerminal('root\n', 'runs', 'release', 'root');
    const out = stripAnsi(result.stdout);
    expect(result.status, result.stderr).toBe(0);
    expect(out).toMatch(/^Run: +root$/m);
    expect(out).toMatch(/^Cost cap: +\$2\.0000$/m);
    expect(out).toMatch(/^Recorded spend: +\$0\.5000$/m);
    expect(out).toMatch(/^Added as spent: +\$1\.5000 \(/m);
    expect(out).toMatch(/provider may still bill calls that were already sent/);
    expect(out).toMatch(/Released\. The run is errored and counts \$2\.0000 as spent\./);
    expect(rootStatus()).toBe('errored');

    const again = await atTerminal('root\n', 'runs', 'release', 'root');
    expect(again.status).toBe(1);
    expect(stderrText(again)).toContain('Run root was already released.');
  });

  it.each([['y\n'], ['']])('still asks with --yes, and %j releases nothing', async (input) => {
    const result = await atTerminal(input, '--yes', 'runs', 'release', 'root');
    expect(result.status).toBe(1);
    expect(stripAnsi(result.stdout)).toMatch(/To confirm, type the run ID: root/);
    expect(stripAnsi(result.stdout)).toMatch(/Nothing was released\./);
    expect(rootStatus()).toBe('running');
  });

  it.each([[[]], [['--yes']], [['--yes', '--ndjson']]])(
    'refuses without a terminal (%j)',
    async (flags) => {
      const result = await runCli([...flags, 'runs', 'release', 'root'], {
        home,
        input: 'root\n',
      });
      expect(result.status).toBe(1);
      expect(stderrText(result)).toMatch(/needs a terminal.*--yes does not skip this/);
      if (flags.includes('--ndjson'))
        expect(ndjsonEvents(result).map((event) => event.type)).toContain('cli_error');
      expect(rootStatus()).toBe('running');
    },
  );
});
