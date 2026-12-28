import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from '../helpers/cli-contract.js';

const script = join(REPO_ROOT, 'scripts/live-provider-check.sh');
const proxyModel = 'gpt-6-luna';
const hasExpect = spawnSync('sh', ['-c', 'command -v expect'], { stdio: 'ignore' }).status === 0;
const temporaryDirectories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function cleanEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(OPENAI|ANTHROPIC|LITELLM|LC_CONFIG|LC_LIVE)_/.test(name)) delete env[name];
  }
  for (const name of [
    'CI',
    'CONTINUOUS_INTEGRATION',
    'GITHUB_ACTIONS',
    'GITLAB_CI',
    'JENKINS_URL',
    'BUILDKITE',
    'NODE_OPTIONS',
    'NODE_PATH',
  ])
    delete env[name];
  return { ...env, ...extra };
}

function run(
  args: string[],
  options: {
    terminal?: boolean;
    answer?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {},
): Promise<{ code: number | null; output: string }> {
  const command = options.terminal ? 'expect' : 'bash';
  const commandArgs = options.terminal
    ? [
        '-c',
        'set timeout -1; spawn bash $env(TEST_SCRIPT) {*}[split $env(TEST_ARGS)]; expect -exact "Type PAY to authorize this provider run:" { send -- "$env(TEST_ANSWER)\\r"; expect eof } eof {}; catch wait result; exit [lindex $result 3]',
      ]
    : [script, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: REPO_ROOT,
      env: cleanEnvironment({
        ...options.env,
        TEST_ANSWER: options.answer ?? 'NO',
        TEST_SCRIPT: script,
        TEST_ARGS: args.join(' '),
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      try {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }, options.timeoutMs ?? 110_000);
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      if (timedOut) reject(new Error(`Timed out waiting for live provider check: ${output}`));
      else resolve({ code, output });
    });
    child.stdin.end();
  });
}

async function proxy(options: { fail?: boolean } = {}) {
  const requests: Array<{ authorization?: string; body: string }> = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      requests.push({ authorization: request.headers.authorization, body });
      if (options.fail) {
        response.writeHead(400);
        response.end('provider failure sk-test-secret');
        return;
      }
      const content =
        'Fatti: fatti simulati.\nDiritto: norme applicabili.\nMotivazione: esame simulato.\nDispositivo: accoglimento simulato.';
      response.writeHead(200, {
        'content-type': 'application/json',
        'x-litellm-response-cost': '0',
      });
      response.end(
        JSON.stringify({
          model: proxyModel,
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing proxy address');
  return { requests, url: `http://127.0.0.1:${address.port}/v1` };
}

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'lc-live-test-'));
  temporaryDirectories.push(directory);
  return directory;
}

describe('manual live provider check', () => {
  it('refuses CI and noninteractive invocation before touching providers', async () => {
    const ci = await run(['openai'], { env: { CI: 'true', OPENAI_API_KEY: 'sk-test-secret' } });
    expect(ci.code).not.toBe(0);
    expect(ci.output).toContain('CI');
    const noninteractive = await run(['openai'], { env: { OPENAI_API_KEY: 'sk-test-secret' } });
    expect(noninteractive.code).not.toBe(0);
    expect(noninteractive.output).toContain('terminal');
    expect(ci.output + noninteractive.output).not.toContain('sk-test-secret');
  });

  it.skipIf(!hasExpect)(
    'does not contact the proxy when authorization is declined',
    async () => {
      const fake = await proxy();
      const directory = tempDirectory();
      const bin = tempDirectory();
      writeFileSync(
        join(bin, 'node'),
        `#!/bin/bash\nif [[ "$1" == */dist/cli/index.js && "$2" == db ]]; then sleep 14; fi\nexec "${process.execPath}" "$@"\n`,
        { mode: 0o755 },
      );
      const result = await run(['litellm'], {
        terminal: true,
        answer: 'no',
        env: {
          TMPDIR: directory,
          HOME: join(directory, 'home'),
          PATH: `${bin}:${process.env.PATH}`,
          LC_LIVE_LITELLM_URL: fake.url,
          LC_LIVE_LITELLM_MODEL: proxyModel,
          LITELLM_API_KEY: 'sk-test-secret',
        },
      });
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain('Not authorized');
      expect(result.output).toContain(`Destination: ${fake.url}`);
      expect(result.output).toContain('proxy may forward case data');
      expect(result.output.indexOf(`Destination: ${fake.url}`)).toBeLessThan(
        result.output.indexOf('Type PAY to authorize'),
      );
      expect(result.output).not.toContain('sk-test-secret');
      expect(fake.requests).toHaveLength(0);
      expect(readdirSync(directory)).toEqual([]);
    },
    120_000,
  );

  it.skipIf(!hasExpect)(
    'offers the default Anthropic model the cap its estimate suggests',
    async () => {
      const directory = tempDirectory();
      const result = await run(['anthropic'], {
        terminal: true,
        answer: 'no',
        env: {
          TMPDIR: directory,
          HOME: join(directory, 'home'),
          ANTHROPIC_API_KEY: 'sk-test-secret',
        },
      });
      expect(result.output).not.toContain('FAILED');
      expect(result.output).toContain('Not authorized');
      const shown = /Estimated cap: USD (\d+\.\d{2})\./.exec(result.output);
      expect(shown, result.output).not.toBeNull();
      // One call of the default model can reserve 0.63 USD, so a fixed 0.25 cap is refused.
      expect(Number(shown![1])).toBeGreaterThanOrEqual(0.63);
      expect(result.output).not.toContain('sk-test-secret');
      expect(readdirSync(directory)).toEqual([]);
    },
    120_000,
  );

  it.skipIf(!hasExpect)('terminates a stalled check before the test timeout', async () => {
    const bin = tempDirectory();
    writeFileSync(join(bin, 'node'), '#!/bin/bash\nsleep 30\n', { mode: 0o755 });
    await expect(
      run(['litellm'], {
        terminal: true,
        timeoutMs: 500,
        env: { PATH: `${bin}:${process.env.PATH}` },
      }),
    ).rejects.toThrow('Timed out waiting for live provider check');
  });

  it.skipIf(!hasExpect)(
    'runs the actual CLI against a local proxy after confirmation',
    async () => {
      const fake = await proxy();
      const directory = tempDirectory();
      const result = await run(['litellm'], {
        terminal: true,
        answer: 'PAY',
        env: {
          TMPDIR: directory,
          HOME: join(directory, 'home'),
          LC_LIVE_LITELLM_URL: fake.url,
          LC_LIVE_LITELLM_MODEL: proxyModel,
          LITELLM_API_KEY: 'sk-test-secret',
          LC_CONFIG_DEFAULT_PROVIDER: 'openai',
          LC_CONFIG_GLOBAL_BUDGET_USD: '999',
          LC_CONFIG_LITELLM_BASE_URL: 'https://invalid.example',
          LC_MOCK_FAIL_AT: '1',
          LC_MOCK_INTERRUPT_AFTER_TURN: '1',
        },
      });
      expect(result.code, result.output).toBe(0);
      expect(result.output).toMatch(/Estimated cap: USD \d+\.\d{2}\./);
      expect(result.output).toContain('litellm: completed with a transcript.');
      expect(result.output).not.toContain('sk-test-secret');
      expect(fake.requests.length).toBeGreaterThan(0);
      expect(
        fake.requests.every((request) => request.authorization === 'Bearer sk-test-secret'),
      ).toBe(true);
      expect(fake.requests.every((request) => JSON.parse(request.body).model === proxyModel)).toBe(
        true,
      );
      expect(readdirSync(directory)).toEqual([]);
    },
    120_000,
  );

  it.skipIf(!hasExpect)(
    'fails without printing a provider error containing a secret',
    async () => {
      const fake = await proxy({ fail: true });
      const result = await run(['litellm'], {
        terminal: true,
        answer: 'PAY',
        env: {
          LC_LIVE_LITELLM_URL: fake.url,
          LC_LIVE_LITELLM_MODEL: proxyModel,
          LITELLM_API_KEY: 'sk-test-secret',
        },
      });
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain('FAILED: launch litellm run');
      expect(result.output).not.toContain('sk-test-secret');
      expect(fake.requests.length).toBeGreaterThan(0);
    },
    120_000,
  );

  it.skipIf(!hasExpect)(
    'refuses before any provider step when Node cannot load the database module',
    async () => {
      const fake = await proxy();
      const directory = tempDirectory();
      const bin = tempDirectory();
      // A Node whose native addons fail to load, as after a Node upgrade without a rebuild.
      writeFileSync(
        join(bin, 'node'),
        `#!/bin/bash\nexec "${process.execPath}" --no-addons "$@"\n`,
        {
          mode: 0o755,
        },
      );
      const result = await run(['litellm'], {
        terminal: true,
        answer: 'PAY',
        env: {
          TMPDIR: directory,
          PATH: `${bin}:${process.env.PATH}`,
          LC_LIVE_LITELLM_URL: fake.url,
          LC_LIVE_LITELLM_MODEL: proxyModel,
          LITELLM_API_KEY: 'sk-test-secret',
        },
      });
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain('better-sqlite3');
      expect(result.output).not.toContain('Type PAY to authorize');
      expect(result.output).not.toContain('sk-test-secret');
      expect(fake.requests).toHaveLength(0);
      expect(readdirSync(directory)).toEqual([]);
    },
    120_000,
  );

  it.skipIf(!hasExpect)(
    'refuses control characters, C1 included, in the model or destination it would show',
    async () => {
      const fake = await proxy();
      const cases = [
        { LC_LIVE_LITELLM_URL: fake.url, LC_LIVE_LITELLM_MODEL: `${proxyModel}\u001b[2J` },
        { LC_LIVE_LITELLM_URL: fake.url, LC_LIVE_LITELLM_MODEL: `${proxyModel}\u009b2J` },
        { LC_LIVE_LITELLM_URL: `${fake.url}\u001b[2J`, LC_LIVE_LITELLM_MODEL: proxyModel },
        { LC_LIVE_LITELLM_URL: `${fake.url}\u009d0;x\u0007`, LC_LIVE_LITELLM_MODEL: proxyModel },
      ];
      for (const env of cases) {
        const directory = tempDirectory();
        const result = await run(['litellm'], {
          terminal: true,
          answer: 'NO',
          env: { ...env, TMPDIR: directory, LITELLM_API_KEY: 'sk-test-secret' },
        });
        expect(result.code, result.output).not.toBe(0);
        expect(result.output).toContain('cannot contain control characters');
        expect(result.output).not.toContain('Type PAY to authorize');
        // eslint-disable-next-line no-control-regex -- control characters are what this checks
        expect(result.output).not.toMatch(/[\u001b\u0080-\u009f]/);
      }
      expect(fake.requests).toHaveLength(0);
    },
    240_000,
  );

  it.skipIf(!hasExpect)(
    'rejects a proxy URL containing credentials without revealing them',
    async () => {
      const fake = await proxy();
      const result = await run(['litellm'], {
        terminal: true,
        answer: 'NO',
        env: {
          LC_LIVE_LITELLM_URL: fake.url.replace('http://', 'http://user:sk-test-secret@'),
          LC_LIVE_LITELLM_MODEL: proxyModel,
        },
      });
      expect(result.code).not.toBe(0);
      expect(result.output).toContain('without credentials');
      expect(result.output).not.toContain('sk-test-secret');
      expect(fake.requests).toHaveLength(0);
    },
    120_000,
  );
});
