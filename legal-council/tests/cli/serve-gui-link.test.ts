import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_ENTRY, REPO_ROOT, ensureCompiledCli, makeTempHome } from '../helpers/cli-contract.js';

const homes: string[] = [];
beforeAll(() => ensureCompiledCli());
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

/** Runs `lc serve --gui` until it prints the bearer token line, then stops it. */
function serveOutput(
  home: string,
  extra: string[] = [],
  env: NodeJS.ProcessEnv = {},
  stopWhen: () => boolean = () => true,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [CLI_ENTRY, '--yes', 'serve', '--gui', '--host', '127.0.0.1', '--port', '0', ...extra],
      { cwd: REPO_ROOT, env: { ...process.env, HOME: home, NO_COLOR: '1', ...env } },
    );
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`lc serve printed no token line:\n${stdout}`));
    }, 30_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (!stdout.includes('Bearer token:')) return;
      const stop = setInterval(() => {
        if (!stopWhen()) return;
        clearInterval(stop);
        clearTimeout(timer);
        child.kill('SIGKILL');
        resolve(stdout);
      }, 20);
    });
    child.on('error', reject);
  });
}

describe.skipIf(!existsSync(join(REPO_ROOT, 'gui/dist/index.html')))('lc serve GUI link', () => {
  it('prints a GUI link whose key is new for each server process, never derived from the token', async () => {
    const home = makeTempHome('lc-serve-link-');
    homes.push(home);
    const keyIn = (stdout: string) =>
      /Legal Council GUI: http:\/\/127\.0\.0\.1:\d+\/#key=([0-9a-f]{64})\n/.exec(stdout)?.[1];
    const first = await serveOutput(home);
    const second = await serveOutput(home);
    const token = readFileSync(join(home, '.legal-council', 'api-token'), 'utf8').trim();
    const derived = createHmac('sha256', token).update('legal-council-gui-session').digest('hex');
    const keys = [keyIn(first), keyIn(second)];
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[1]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys).not.toContain(derived);
    expect(first).toContain(
      `Bearer token: read it from ${join(home, '.legal-council', 'api-token')}`,
    );
    expect(first).not.toContain(token);
  });

  it('--open hands the browser a private launcher file, never the key', async () => {
    const home = makeTempHome('lc-serve-open-');
    homes.push(home);
    // A stand-in for open / xdg-open that records the argv it was given.
    const bin = join(home, 'bin');
    const argvLog = join(home, 'browser-argv');
    mkdirSync(bin);
    for (const name of ['open', 'xdg-open']) {
      writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvLog}'\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const stdout = await serveOutput(home, ['--open'], { PATH: `${bin}:${process.env.PATH}` }, () =>
      existsSync(argvLog),
    );
    const link = /Legal Council GUI: (\S+)/.exec(stdout)?.[1] ?? '';
    const key = link.split('#key=')[1] ?? '';
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    const argv = readFileSync(argvLog, 'utf8').trim();
    const launcher = join(home, '.legal-council', 'gui-launcher.html');
    expect(argv).toBe(launcher);
    expect(argv).not.toContain(key);
    expect(statSync(launcher).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, '.legal-council')).mode & 0o777).toBe(0o700);
    expect(readFileSync(launcher, 'utf8')).toContain(`location.replace(${JSON.stringify(link)})`);
  });
});
