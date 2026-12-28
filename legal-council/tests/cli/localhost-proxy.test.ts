/**
 * The warning about a `localhost` LiteLLM proxy address goes to stderr when the address is saved
 * and before data is sent. The proxies here are closed ports, so nothing leaves the machine.
 */

import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createdRunId, makeTempHome, runCli, stderrText } from '../helpers/cli-contract.js';

const home = makeTempHome('lc-localhost-proxy-');
const CASE = 'localhost-case';
let port: number;
let env: Record<string, string>;

const cli = (args: string[], extra: Record<string, string> = {}) =>
  runCli(args, { home, env: extra });

async function ok(...args: string[]) {
  const result = await cli(args);
  expect(result.status, result.stderr).toBe(0);
  return result;
}

/** Every stdout line parses as JSON, so the warning did not reach a machine-readable stream. */
function expectNdjson(stdout: string): void {
  for (const line of stdout.trim().split('\n')) expect(() => JSON.parse(line)).not.toThrow();
}

const warning = () => `Use http://127.0.0.1:${port} instead`;

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const found = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return found;
}

beforeAll(async () => {
  port = await closedPort();
  env = {
    LC_CONFIG_DEFAULT_PROVIDER: 'litellm',
    LC_CONFIG_DEFAULT_MODEL: 'claude-sonnet-5-5',
    LC_CONFIG_LITELLM_BASE_URL: `http://localhost:${port}`,
  };
  const document = join(home, 'atto.txt');
  writeFileSync(document, 'Atto di citazione. Il convenuto non ha pagato il canone.\n');
  await ok('config', 'set', 'default_provider', 'mock');
  await ok('cases', 'create', 'civil', 'attore', '2024-01-15', '--id', CASE);
  await ok('cases', 'upload', CASE, document, '--side', 'attore', '--classification', 'claim');
}, 120_000);

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('saving a localhost proxy address', () => {
  it('config set saves it and warns on stderr', async () => {
    const url = `http://localhost:${port}`;
    const saved = await ok('config', 'set', 'litellm_base_url', url);
    expect(saved.stdout).toContain(`Set litellm_base_url = ${url}`);
    expect(saved.stdout).not.toContain('another program');
    expect(stderrText(saved)).toContain(warning());

    const ndjson = await ok('--ndjson', 'config', 'set', 'litellm_base_url', url);
    expect(stderrText(ndjson)).toContain(warning());
    expectNdjson(ndjson.stdout);

    const safe = await ok('config', 'set', 'litellm_base_url', `http://127.0.0.1:${port}`);
    expect(safe.stderr).not.toContain('another program');
  });

  it('setup warns about --base-url and about an environment override', async () => {
    const setup = ['--ndjson', 'setup', '--provider', 'litellm'];
    const given = await ok(...setup, '--base-url', `http://localhost:${port}`);
    expect(stderrText(given)).toContain(warning());
    expectNdjson(given.stdout);
    await ok('config', 'reset', '--key', 'litellm_base_url');
    const inherited = await cli(setup, env);
    expect(inherited.status, inherited.stderr).toBe(0);
    expect(stderrText(inherited)).toContain(warning());
    await ok('config', 'set', 'default_provider', 'mock');
  });
});

describe('sending data to a localhost proxy address', () => {
  it('AI drafting warns with the disclosure and again before the confirmed draft', async () => {
    const draft = ['cases', 'draft-dossier', CASE, '--ai', '--json'];
    const disclosed = await cli(draft, env);
    expect(disclosed.status).toBe(1);
    expect(disclosed.stdout).toBe('');
    expect(stderrText(disclosed)).toContain(warning());

    const confirmed = await cli(
      [
        ...draft,
        '--confirm-provider-disclosure',
        '--expected-provider',
        'litellm',
        '--expected-base-url',
        `http://localhost:${port}`,
        '--expected-model',
        'claude-sonnet-5-5',
      ],
      env,
    );
    expect(confirmed.stdout).toBe('');
    expect(stderrText(confirmed)).toContain(warning());

    const local = await cli(['cases', 'draft-dossier', CASE, '--json'], env);
    expect(local.status, local.stderr).toBe(0);
    expect(local.stderr).not.toContain('another program');
  });

  it('runs launch warns before the prompt and with --yes', async () => {
    await ok('cases', 'finalize-dossier', CASE);
    const create = ['runs', 'create', CASE, 'civil_ordinary', '--n-runs', '1'];
    const runId = createdRunId(await ok(...create, '--cost-cap', '50'));

    const prompted = await cli(['runs', 'launch', runId], env);
    expect(prompted.status).toBe(1);
    expect(stderrText(prompted)).toContain(warning());

    const offline = await cli(['runs', 'launch', runId], {
      LC_CONFIG_LITELLM_BASE_URL: `http://localhost:${port}`,
    });
    expect(offline.stderr).not.toContain('another program');

    const launched = await cli(['--ndjson', 'runs', 'launch', runId, '--yes'], env);
    expect(stderrText(launched)).toContain(warning());
    expect(launched.stdout).toContain('"run_started"');
    expectNdjson(launched.stdout);
  }, 90_000);
});
