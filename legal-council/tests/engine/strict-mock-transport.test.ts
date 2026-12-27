import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderSnapshot, RunSnapshot } from '../../src/types/run-store.js';
import {
  bindStrictMockTransport,
  mockTestControlsEnabled,
  strictMockTestControls,
} from '../../src/engine/strict-mock-transport.js';
import { strictCostComplete, strictCostRecord } from '../../src/engine/strict-worker-cost.js';
import { callDrained } from '../../src/engine/strict-worker-transport.js';

function snapshot(): RunSnapshot {
  const provider: ProviderSnapshot = {
    provider: 'mock',
    baseUrl: '',
    model: 'mock',
    maxTokens: 100,
    maxTokensField: 'max_tokens',
    temperature: null,
    stream: false,
    streamUsage: false,
    timeoutMs: 1000,
    extraBody: {},
    credentialScope: '',
  };
  return {
    provider,
    pricing: { version: 'token-v1', inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
  } as unknown as RunSnapshot;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('isolated strict mock transport', () => {
  it('validates the clean checkpoint interruption control', () => {
    expect(
      strictMockTestControls({ NODE_ENV: 'test', LC_MOCK_INTERRUPT_AFTER_TURN: '3' }),
    ).toMatchObject({
      interruptAfterTurn: 3,
    });
    for (const value of ['', '0', '-1', '01', '1.0', '9007199254740992']) {
      expect(() =>
        strictMockTestControls({ NODE_ENV: 'test', LC_MOCK_INTERRUPT_AFTER_TURN: value }),
      ).toThrow(/invalid strict mock test controls/i);
    }
  });

  it.each([undefined, 'production', 'development', 'TEST'])(
    'ignores every mock control, valid or not, when NODE_ENV is %j',
    (nodeEnv) => {
      for (const env of [
        { LC_MOCK_FAIL_AT: '1', LC_MOCK_TEST_GATE: '/tmp/gate', LC_MOCK_INTERRUPT_AFTER_TURN: '1' },
        { LC_MOCK_FAIL_AT: 'x', LC_MOCK_TEST_GATE: 'relative', LC_MOCK_INTERRUPT_AFTER_TURN: '0' },
      ]) {
        expect(mockTestControlsEnabled({ ...env, NODE_ENV: nodeEnv })).toBe(false);
        expect(strictMockTestControls({ ...env, NODE_ENV: nodeEnv })).toEqual({});
      }
    },
  );

  it('returns repeatable complete zero-cost acts and rulings without network or environment state', async () => {
    vi.stubEnv('LC_MOCK_FAIL_AT', '1');
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    const run = snapshot();
    const transport = bindStrictMockTransport(run);
    const request = {
      role: 'giudice',
      tier: 1,
      prompt: 'Fase: decisione\nAtto: sentenza',
      schema: 'Sentenza_civile',
    };
    const result = await callDrained(transport, request);
    expect(await callDrained(transport, request)).toEqual(result);
    expect(result).toEqual({
      content: expect.stringContaining('Accoglimento simulato'),
      isAiGenerated: true,
      tokens: { input: 0, output: 0, total: 0, source: 'estimate' },
      costUsd: 0,
      costComplete: true,
    });
    for (const section of ['Fatti:', 'Diritto:', 'Motivazione:', 'Dispositivo:']) {
      expect(result.content).toContain(section);
    }
    const cost = strictCostRecord(run, 'child', 'call', result);
    expect(cost).toEqual({
      id: 'call',
      runId: 'child',
      provider: 'mock',
      model: 'mock',
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(strictCostComplete(result, cost)).toBe(true);
    expect(
      (await callDrained(transport, { ...request, schema: 'Sentenza_penale' })).content,
    ).toContain("Assoluzione simulata dell'imputato.");
    expect(
      (await callDrained(transport, { ...request, prompt: 'Atto: decreto', schema: 'Ordinanza' }))
        .content,
    ).toContain('Atto simulato: decreto');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not retain mutable settings or share results between invocations', async () => {
    const run = snapshot();
    const transport = bindStrictMockTransport(run);
    run.provider.provider = 'openai';
    run.pricing.inputUsdPerMillion = 100;
    const params = { role: 'attore', tier: 2, prompt: 'Atto: memoria' };
    const first = await callDrained(transport, params);
    first.tokens!.input = 99;
    expect((await callDrained(transport, params)).tokens?.input).toBe(0);
  });

  it('confirms drain after success and a local call failure, then permits another call', async () => {
    const transport = bindStrictMockTransport(snapshot());
    const invalid = {
      role: 'judge',
      tier: 1,
      get prompt(): string {
        throw new Error('local failure');
      },
    };
    await expect(callDrained(transport, invalid)).rejects.toThrow();
    await expect(transport.drain()).resolves.toBeUndefined();
    await expect(
      callDrained(transport, { role: 'judge', tier: 1, prompt: 'test' }),
    ).resolves.toMatchObject({ costUsd: 0, costComplete: true });
    await expect(transport.drain()).resolves.toBeUndefined();
  });

  it.each([
    ['provider', (run: RunSnapshot) => (run.provider.provider = 'openai')],
    ['endpoint', (run: RunSnapshot) => (run.provider.baseUrl = 'https://example.test')],
    ['model', (run: RunSnapshot) => (run.provider.model = 'other')],
    ['credential scope', (run: RunSnapshot) => (run.provider.credentialScope = 'account')],
    ['extra body', (run: RunSnapshot) => (run.provider.extraBody = { api_key: 'secret' })],
    ['extra provider key', (run: RunSnapshot) => Object.assign(run.provider, { retry: true })],
    ['missing provider key', (run: RunSnapshot) => Reflect.deleteProperty(run.provider, 'stream')],
    ['max tokens', (run: RunSnapshot) => (run.provider.maxTokens = 0)],
    ['max tokens field', (run: RunSnapshot) => Reflect.set(run.provider, 'maxTokensField', 'bad')],
    ['temperature', (run: RunSnapshot) => (run.provider.temperature = NaN)],
    ['stream', (run: RunSnapshot) => Reflect.set(run.provider, 'stream', 'false')],
    ['stream usage', (run: RunSnapshot) => Reflect.set(run.provider, 'streamUsage', null)],
    ['timeout', (run: RunSnapshot) => (run.provider.timeoutMs = 86400001)],
    ['pricing version', (run: RunSnapshot) => (run.pricing.version = 'other')],
    ['input price', (run: RunSnapshot) => (run.pricing.inputUsdPerMillion = 1)],
    ['output price', (run: RunSnapshot) => (run.pricing.outputUsdPerMillion = NaN)],
    ['extra pricing key', (run: RunSnapshot) => (run.pricing.other = 0)],
    ['missing pricing key', (run: RunSnapshot) => delete run.pricing.outputUsdPerMillion],
  ])('rejects invalid frozen %s', (_label, mutate) => {
    const run = snapshot();
    mutate(run);
    expect(() => bindStrictMockTransport(run)).toThrow('Invalid strict mock settings');
  });
});
