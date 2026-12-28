import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempHome, productEvents, runCli } from '../helpers/cli-contract.js';

const home = makeTempHome('lc-draft-disclosure-');
const caseId = 'draft-disclosure-case';
const document = join(home, 'evidence.txt');

async function cli(...args: string[]) {
  return runCli(args, { home });
}

beforeAll(async () => {
  writeFileSync(document, 'Evidence text for the dossier.');
  for (const args of [
    ['config', 'set', 'default_provider', 'mock'],
    ['cases', 'create', 'civil', 'attore', '2024-01-15', '--id', caseId],
    ['cases', 'upload', caseId, document, '--side', 'attore', '--classification', 'claim'],
  ]) {
    const result = await cli(...args);
    expect(result.status, result.stderr).toBe(0);
  }
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('CLI AI drafting disclosure', () => {
  it.each([
    ['openai', 'OpenAI at https://api.openai.com/v1'],
    ['anthropic', 'Anthropic at https://api.anthropic.com/v1'],
    ['litellm', 'the LiteLLM proxy at https://proxy.example/v1'],
    ['mock', 'the offline mock provider (no network)'],
  ])('discloses the %s destination without needing credentials', async (provider, destination) => {
    const result = await runCli(['cases', 'draft-dossier', caseId, '--ai'], {
      home,
      env: {
        LC_CONFIG_DEFAULT_PROVIDER: provider,
        LC_CONFIG_LITELLM_BASE_URL: 'https://proxy.example/v1',
      },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(destination);
    expect(result.stderr).toContain('may forward text to another provider');
  });

  it('discloses the normalized proxy URL used for consent', async () => {
    const result = await runCli(['cases', 'draft-dossier', caseId, '--ai'], {
      home,
      env: {
        LC_CONFIG_DEFAULT_PROVIDER: 'litellm',
        LC_CONFIG_LITELLM_BASE_URL: '  https://proxy.example/v1  ',
      },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('the LiteLLM proxy at https://proxy.example/v1 with model');
  });

  it.each([
    { missing: 'all destination terms', options: [] },
    { missing: 'provider and base URL', options: ['--confirm-provider-disclosure'] },
    {
      missing: 'base URL',
      options: ['--confirm-provider-disclosure', '--expected-provider', 'mock'],
    },
    { missing: 'provider', options: ['--confirm-provider-disclosure', '--expected-base-url', ''] },
    {
      missing: 'model',
      options: [
        '--confirm-provider-disclosure',
        '--expected-provider',
        'mock',
        '--expected-base-url',
        '',
      ],
    },
    {
      missing: 'disclosure confirmation',
      options: ['--expected-provider', 'mock', '--expected-base-url', ''],
    },
  ])(
    'shows the actual destination when missing $missing',
    async ({ options }) => {
      const result = await runCli(['cases', 'draft-dossier', caseId, '--ai', ...options], {
        home,
        timeoutMs: 15_000,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('offline mock provider');
      expect(result.stderr).toContain('--expected-provider');
      expect(result.stderr).toContain('--expected-base-url');
      expect(result.stderr).toContain('--expected-model');
    },
    20_000,
  );

  it('reports disclosure errors in JSON and NDJSON modes without human stdout', async () => {
    const json = await cli('cases', 'draft-dossier', caseId, '--ai', '--json');
    expect(json.status).not.toBe(0);
    expect(json.stdout).toBe('');
    expect(json.stderr).toContain('offline mock provider');

    const ndjson = await cli('--ndjson', 'cases', 'draft-dossier', caseId, '--ai');
    expect(ndjson.status).not.toBe(0);
    const events = productEvents(ndjson);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'cli_error',
      payload: { kind: 'consent_required' },
    });
    expect(events[0].payload.error).toContain('offline mock provider');
    expect(
      ndjson.stdout
        .trim()
        .split('\n')
        .every((line) => JSON.parse(line)),
    ).toBe(true);
  });

  it('rejects a changed provider or proxy before attempting extraction', async () => {
    for (const [provider, baseUrl] of [
      ['openai', 'https://api.openai.com/v1'],
      ['mock', 'https://old-proxy.example/v1'],
    ]) {
      const result = await cli(
        'cases',
        'draft-dossier',
        caseId,
        '--ai',
        '--confirm-provider-disclosure',
        '--expected-provider',
        provider,
        '--expected-base-url',
        baseUrl,
        '--expected-model',
        'mock',
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('destination changed');
    }
  });

  it('discloses the model and refuses a draft confirmed for another model', async () => {
    const disclosed = await cli('cases', 'draft-dossier', caseId, '--ai');
    expect(disclosed.stderr).toContain('offline mock provider (no network) with model mock');
    const result = await cli(
      'cases',
      'draft-dossier',
      caseId,
      '--ai',
      '--confirm-provider-disclosure',
      '--expected-provider',
      'mock',
      '--expected-base-url',
      '',
      '--expected-model',
      'gpt-other',
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('destination changed');
  });

  it('drafts when the confirmed offline destination matches', async () => {
    const result = await cli(
      'cases',
      'draft-dossier',
      caseId,
      '--ai',
      '--confirm-provider-disclosure',
      '--expected-provider',
      'mock',
      '--expected-base-url',
      '',
      '--expected-model',
      'mock',
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Evidence text');
  });
});
