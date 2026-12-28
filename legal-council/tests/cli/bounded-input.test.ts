/**
 * Files and streams the user names are read with a byte limit. A size check before the read does
 * not bound a pipe, a device or /dev/fd, which report a small or zero size.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempHome, runCli, stderrText } from '../helpers/cli-contract.js';

const KEY = `sk-${'a'.repeat(40)}`;
const OVERSIZED_KEY = `sk-${'a'.repeat(20_000)}`;

let home: string;

beforeAll(async () => {
  home = makeTempHome('lc-bounded-input-');
  for (const args of [
    ['db', 'init'],
    ['cases', 'create', 'civil', 'attore', '2024-01-15', '--id', 'bounded-case'],
  ]) {
    const result = await runCli(['--yes', ...args], { home });
    expect(result.status, result.stderr).toBe(0);
  }
}, 60_000);

describe('cases upload', () => {
  it('refuses a path that is not a regular file before reading it', async () => {
    // A name with an allowed extension that leads to this process's stdin pipe.
    const pipe = join(home, 'pipe.txt');
    symlinkSync('/dev/stdin', pipe);
    const result = await runCli(
      [
        '--yes',
        'cases',
        'upload',
        'bounded-case',
        pipe,
        '--side',
        'attore',
        '--classification',
        'claim',
      ],
      { home, input: 'Atto di citazione. Il convenuto non ha pagato il canone.\n' },
    );
    expect(result.status).toBe(1);
    expect(stderrText(result)).toMatch(/must be a regular file/);
  });
});

describe('keys set', () => {
  it('refuses an oversized key piped on stdin', async () => {
    const result = await runCli(['--yes', 'keys', 'set', 'openai'], {
      home,
      input: OVERSIZED_KEY,
    });
    expect(result.status).toBe(1);
    expect(stderrText(result)).toMatch(/Key on stdin too large/);
  });

  it('refuses an oversized key file', async () => {
    const file = join(home, 'big-key.txt');
    writeFileSync(file, OVERSIZED_KEY);
    const result = await runCli(['--yes', 'keys', 'set', 'openai', file], { home });
    expect(result.status).toBe(1);
    expect(stderrText(result)).toMatch(/Key file too large/);
  });

  it('still reads a key from a path that is a pipe, as process substitution gives', async () => {
    const result = await runCli(['--yes', 'keys', 'set', 'openai', '/dev/stdin'], {
      home,
      input: `${KEY}\n`,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('API key stored for provider "openai"');
  });
});

describe('corpus build', () => {
  it('refuses an oversized source before parsing it', async () => {
    const file = join(home, 'big-corpus.json');
    writeFileSync(file, `{"lawName":"x","articles":[]}${' '.repeat(21 * 1024 * 1024)}`);
    const result = await runCli(['--yes', 'corpus', 'build', file, '--dry-run'], { home });
    expect(result.status).toBe(1);
    expect(stderrText(result)).toMatch(/Corpus source too large/);
  });
});
