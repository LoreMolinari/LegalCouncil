// Several `lc serve` processes may start at once against one HOME. They must all end up with the
// one token in the file, and none may read a half-written file. The compiled module runs in
// separate processes because the race is between processes.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readApiToken } from '../../src/api/auth.js';
import { REPO_ROOT } from '../helpers/cli-contract.js';

const AUTH_MODULE = pathToFileURL(join(REPO_ROOT, 'dist/api/auth.js')).href;
const STARTERS = 16;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-token-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Start one process that waits until `startAt`, then calls ensureApiToken. */
function starter(path: string, startAt: number): Promise<string> {
  const script = `
    const { ensureApiToken } = await import(${JSON.stringify(AUTH_MODULE)});
    while (Date.now() < ${startAt}) {}
    try { process.stdout.write(ensureApiToken(${JSON.stringify(path)})); }
    catch (e) { process.stdout.write('ERROR ' + e.message); }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script]);
    let out = '';
    child.stdout.on('data', (chunk) => (out += String(chunk)));
    child.on('error', reject);
    child.on('close', () => resolve(out));
  });
}

describe('API token file', () => {
  it('gives every concurrent starter the same complete token, the one in the file', async () => {
    const path = join(dir, 'home', '.legal-council', 'api-token');
    const startAt = Date.now() + 1500;
    const tokens = await Promise.all(
      Array.from({ length: STARTERS }, () => starter(path, startAt)),
    );
    const stored = readFileSync(path, 'utf8').trim();
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(tokens)).toEqual(new Set([stored]));
    expect(statSync(path).mode & 0o777).toBe(0o600);
  }, 30_000);

  it('reads an existing token without creating a missing one', () => {
    const path = join(dir, 'api-token');
    expect(() => readApiToken(path)).toThrow(/lc serve/);
    expect(existsSync(path)).toBe(false);
  });
});
