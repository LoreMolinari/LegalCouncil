import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderSnapshot, RunSnapshot } from '../../src/types/run-store.js';
import { callDrained } from '../../src/engine/strict-worker-transport.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import {
  bindStrictHttpTransport,
  bindStrictPreparedHttpTransport,
} from '../../src/services/strict-http-transport.js';
import {
  freezeStrictV2Pricing,
  freezeStrictV2ProxyPricing,
} from '../../src/engine/strict-v2-pricing.js';

const servers: http.Server[] = [];
const key = 'test-key';
const params = { role: 'judge', tier: 1, prompt: 'private facts', schema: 'sentenza' };

async function server(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  const instance = http.createServer(handler);
  servers.push(instance);
  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));
  const address = instance.address();
  if (!address || typeof address === 'string') throw new Error('No listening address');
  return `http://127.0.0.1:${address.port}/v1`;
}

function snapshot(baseUrl: string): RunSnapshot {
  const provider: ProviderSnapshot = {
    provider: 'litellm',
    baseUrl,
    model: 'test-model',
    maxTokens: 100,
    maxTokensField: 'max_tokens',
    temperature: null,
    stream: false,
    streamUsage: false,
    timeoutMs: 1000,
    extraBody: {},
    credentialScope: deriveStrictProviderCredentialScope({
      provider: 'litellm',
      baseUrl,
      apiKey: key,
    }),
  };
  return {
    provider,
    pricing: { version: 'token-v1', inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
  } as unknown as RunSnapshot;
}

function proxySnapshot(baseUrl: string): RunSnapshot {
  const run = snapshot(baseUrl);
  const policy = freezeStrictV2ProxyPricing({
    provider: 'litellm',
    model: run.provider.model,
    validFrom: '2026-11-15',
    validThrough: '2026-11-15',
    maxInputTokens: 300_000,
    maxOutputTokens: run.provider.maxTokens,
    cacheMode: 'included-in-input-no-storage',
  });
  if (!policy.ok) throw new Error(policy.reason);
  run.pricing = { ...run.pricing, policy: { ...policy.value } };
  return run;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    servers.splice(0).map(
      (instance) =>
        new Promise<void>((resolve, reject) => {
          instance.closeAllConnections();
          instance.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

describe('isolated strict HTTP transport', () => {
  it('dispatches one exact prepared proxy request and accepts aliased model and excess reported cost', async () => {
    const bodies: string[] = [];
    let reportedCost = '0';
    const baseUrl = await server((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        bodies.push(body);
        response.writeHead(200, { 'x-litellm-response-cost': reportedCost });
        response.end(
          JSON.stringify({
            model: 'upstream/model-alias',
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
      });
    });
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
    const run = proxySnapshot(baseUrl);
    const transport = bindStrictPreparedHttpTransport(run, key);
    const other = bindStrictPreparedHttpTransport(run, key);
    const request = transport.prepare(params, { tokensPerByte: 1, framingTokens: 100 });
    const foreign = other.prepare(params, { tokensPerByte: 1, framingTokens: 100 });
    expect(request.costUpperBoundUsd).toBeNull();
    if (!('proxyCostEstimateUsd' in request)) throw new Error('Expected proxy estimate');
    reportedCost = String(request.proxyCostEstimateUsd + 1);
    run.pricing.inputUsdPerMillion = 1000;
    run.provider.model = 'changed';
    await expect(transport.callPrepared({ ...request })).rejects.toThrow('unavailable');
    await expect(transport.callPrepared(foreign)).rejects.toThrow('unavailable');
    await expect(transport.callPrepared(request)).resolves.toMatchObject({
      content: 'ok',
      tokens: { input: 10, output: 5 },
      costUsd: Number(reportedCost),
      costComplete: true,
    });
    await transport.drain();
    await expect(transport.callPrepared(request)).rejects.toThrow('unavailable');
    expect(bodies).toEqual([request.body]);
    await Promise.all([transport.close(), other.close()]);
  });

  it('uses frozen rates for a completed prepared proxy response without reported cost', async () => {
    const baseUrl = await server((_request, response) =>
      response.end(
        JSON.stringify({
          model: 'another-model',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }),
      ),
    );
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
    const transport = bindStrictPreparedHttpTransport(proxySnapshot(baseUrl), key);
    const request = transport.prepare(params, { tokensPerByte: 1, framingTokens: 100 });
    await expect(transport.callPrepared(request)).resolves.toMatchObject({
      costUsd: 0.0004,
      costComplete: true,
    });
    await transport.close();
  });

  it.each(['input', 'output', 'usage', 'failure'] as const)(
    'rejects prepared proxy %s violations without retrying and retains reported cost',
    async (violation) => {
      let requests = 0;
      let input = 10;
      const baseUrl = await server((_request, response) => {
        requests++;
        response.writeHead(violation === 'failure' ? 503 : 200, {
          'x-litellm-response-cost': '0.25',
        });
        response.end(
          JSON.stringify({
            model: 'alias',
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            usage: {
              prompt_tokens: input,
              completion_tokens: violation === 'output' ? 101 : 5,
              ...(violation === 'usage' ? { total_tokens: 999 } : {}),
            },
          }),
        );
      });
      vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
      const transport = bindStrictPreparedHttpTransport(proxySnapshot(baseUrl), key);
      const request = transport.prepare(params, { tokensPerByte: 1, framingTokens: 100 });
      if (violation === 'input') input = request.inputTokenUpperBound + 1;
      await expect(transport.callPrepared(request)).rejects.toMatchObject({ costUsd: 0.25 });
      await transport.drain();
      await expect(transport.callPrepared(request)).rejects.toThrow('unavailable');
      expect(requests).toBe(1);
      await transport.close();
    },
  );

  it('validates proxy policy separately and retains ordinary legacy snapshots', async () => {
    const baseUrl = await server((_request, response) => response.end());
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
    const legacy = snapshot(baseUrl);
    expect(() => bindStrictPreparedHttpTransport(legacy, key)).toThrow();
    await bindStrictHttpTransport(legacy, key).close();
    const run = proxySnapshot(baseUrl);
    const policy = run.pricing.policy as Record<string, unknown>;
    for (const invalid of [
      { ...policy, model: 'other' },
      { ...policy, maxOutputTokens: 101 },
      { ...policy, extra: true },
      { ...policy, validThrough: 'invalid' },
    ]) {
      run.pricing.policy = invalid as RunSnapshot['pricing']['policy'];
      expect(() => bindStrictPreparedHttpTransport(run, key)).toThrow();
      expect(() => bindStrictHttpTransport(run, key)).toThrow();
    }
  });

  it('refuses prepared proxy requests and responses outside the frozen pricing window', async () => {
    let requests = 0;
    const baseUrl = await server((_request, response) => {
      requests++;
      vi.setSystemTime(new Date('2026-11-16T00:00:01Z'));
      response.writeHead(200, { 'x-litellm-response-cost': '0.25' });
      response.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
    });
    vi.setSystemTime(new Date('2026-11-15T23:59:59Z'));
    const transport = bindStrictPreparedHttpTransport(proxySnapshot(baseUrl), key);
    const stale = transport.prepare(params, { tokensPerByte: 1, framingTokens: 100 });
    const crossing = transport.prepare(params, { tokensPerByte: 1, framingTokens: 100 });
    await expect(transport.callPrepared(crossing)).rejects.toMatchObject({
      message: 'Provider response is outside the frozen pricing window',
      costUsd: 0.25,
    });
    await transport.drain();
    await expect(transport.callPrepared(stale)).rejects.toThrow('pricing unavailable');
    expect(requests).toBe(1);
    await transport.close();
  });

  it.each(['ordinary', 'prepared'])(
    'rejects a scoped credential with trailing whitespace for %s transport before sending',
    async (kind) => {
      let requests = 0;
      const baseUrl = await server((_request, response) => {
        requests++;
        response.end();
      });
      const scopedKey = `${key} `;
      const run = snapshot(baseUrl);
      if (kind === 'prepared') {
        run.provider.provider = 'openai';
        run.provider.model = 'gpt-6-astra';
        run.provider.maxTokensField = 'max_completion_tokens';
        const pricing = freezeStrictV2Pricing({
          provider: 'openai',
          model: 'gpt-6-astra',
          validFrom: '2026-10-25',
          validThrough: '2027-01-23',
          maxInputTokens: 300_000,
          maxOutputTokens: 100,
          cacheMode: 'included-in-input-no-storage',
        });
        if (!pricing.ok) throw new Error(pricing.reason);
        run.pricing = {
          version: 'token-v1',
          inputUsdPerMillion: pricing.value.inputUsdPerMillion,
          outputUsdPerMillion: pricing.value.outputUsdPerMillion,
          policy: { ...pricing.value, sourceUrls: [...pricing.value.sourceUrls] },
        };
      }
      run.provider.credentialScope = deriveStrictProviderCredentialScope({
        provider: run.provider.provider,
        baseUrl,
        apiKey: scopedKey,
      });
      if (kind === 'prepared') {
        vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
        const transport = bindStrictPreparedHttpTransport(run, scopedKey);
        const request = transport.prepare(params, { tokensPerByte: 1, framingTokens: 100 });
        await expect(transport.callPrepared(request)).rejects.toThrow(
          'Invalid strict provider credential',
        );
        await transport.close();
      } else {
        const transport = bindStrictHttpTransport(run, scopedKey);
        await expect(callDrained(transport, params)).rejects.toThrow(
          'Invalid strict provider credential',
        );
        await transport.close();
      }
      expect(requests).toBe(0);
    },
  );

  it('sends exactly the one-use prepared bytes, rejecting copies and foreign artifacts', async () => {
    const bodies: string[] = [];
    const baseUrl = await server((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        bodies.push(body);
        response.end(
          JSON.stringify({
            model: 'gpt-6-astra',
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      });
    });
    const run = snapshot(baseUrl);
    run.provider.provider = 'openai';
    run.provider.model = 'gpt-6-astra';
    run.provider.maxTokensField = 'max_completion_tokens';
    run.provider.credentialScope = deriveStrictProviderCredentialScope({
      provider: 'openai',
      baseUrl,
      apiKey: key,
    });
    const pricing = freezeStrictV2Pricing({
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: '2026-10-25',
      validThrough: '2027-01-23',
      maxInputTokens: 300_000,
      maxOutputTokens: 100,
      cacheMode: 'included-in-input-no-storage',
    });
    if (!pricing.ok) throw new Error(pricing.reason);
    run.pricing = {
      version: 'token-v1',
      inputUsdPerMillion: pricing.value.inputUsdPerMillion,
      outputUsdPerMillion: pricing.value.outputUsdPerMillion,
      policy: { ...pricing.value, sourceUrls: [...pricing.value.sourceUrls] },
    };
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
    const transport = bindStrictPreparedHttpTransport(run, key);
    const other = bindStrictPreparedHttpTransport(run, key);
    const request = transport.prepare(params, { tokensPerByte: 1, framingTokens: 100 });
    const foreign = other.prepare(params, { tokensPerByte: 1, framingTokens: 100 });
    run.provider.model = 'changed';
    await expect(transport.callPrepared({ ...request })).rejects.toThrow('unavailable');
    await expect(transport.callPrepared(foreign)).rejects.toThrow('unavailable');
    expect(bodies).toEqual([]);
    await expect(transport.callPrepared(request)).resolves.toMatchObject({
      content: 'ok',
      costComplete: true,
    });
    await transport.drain();
    expect(bodies).toEqual([request.body]);
    await expect(transport.callPrepared(request)).rejects.toThrow('unavailable');
    await transport.close();
    expect(() => transport.prepare(params, { tokensPerByte: 1, framingTokens: 100 })).toThrow(
      'closed',
    );
    await other.close();
  });

  it('dispatches a prepared request across midnight inside the frozen pricing window', async () => {
    let requests = 0;
    const baseUrl = await server((_request, response) => {
      requests++;
      vi.setSystemTime(new Date('2026-11-16T00:00:01Z'));
      response.end(
        JSON.stringify({
          model: 'gpt-6-astra',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
    });
    const run = snapshot(baseUrl);
    run.provider.provider = 'openai';
    run.provider.model = 'gpt-6-astra';
    run.provider.maxTokensField = 'max_completion_tokens';
    run.provider.credentialScope = deriveStrictProviderCredentialScope({
      provider: 'openai',
      baseUrl,
      apiKey: key,
    });
    const pricing = freezeStrictV2Pricing({
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: '2026-10-25',
      validThrough: '2027-01-23',
      maxInputTokens: 300_000,
      maxOutputTokens: 100,
      cacheMode: 'included-in-input-no-storage',
    });
    if (!pricing.ok) throw new Error(pricing.reason);
    run.pricing = {
      version: 'token-v1',
      inputUsdPerMillion: pricing.value.inputUsdPerMillion,
      outputUsdPerMillion: pricing.value.outputUsdPerMillion,
      policy: { ...pricing.value, sourceUrls: [...pricing.value.sourceUrls] },
    };
    vi.setSystemTime(new Date('2026-11-15T23:59:59Z'));
    const transport = bindStrictPreparedHttpTransport(run, key);
    const request = transport.prepare(params, { tokensPerByte: 1, framingTokens: 100 });
    vi.setSystemTime(new Date('2026-11-16T00:00:00Z'));
    const settled = await transport.callPrepared(request);
    expect(settled).toMatchObject({ content: 'ok', costComplete: true });
    expect(settled.costUsd).toBeGreaterThan(0);
    await transport.drain();
    await expect(transport.callPrepared(request)).rejects.toThrow('unavailable');
    expect(requests).toBe(1);
    await transport.close();
  });

  it.each(['input', 'cost'])(
    'rejects a prepared response exceeding its %s bound while retaining reported cost',
    async (violation) => {
      let input = 0;
      let reportedCost = '0.12';
      const baseUrl = await server((_request, response) => {
        response.writeHead(200, { 'x-litellm-response-cost': reportedCost });
        response.end(
          JSON.stringify({
            model: 'gpt-6-astra',
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: input, completion_tokens: 1 },
          }),
        );
      });
      const run = snapshot(baseUrl);
      run.provider.provider = 'openai';
      run.provider.model = 'gpt-6-astra';
      run.provider.maxTokensField = 'max_completion_tokens';
      run.provider.credentialScope = deriveStrictProviderCredentialScope({
        provider: 'openai',
        baseUrl,
        apiKey: key,
      });
      const pricing = freezeStrictV2Pricing({
        provider: 'openai',
        model: 'gpt-6-astra',
        validFrom: '2026-10-25',
        validThrough: '2027-01-23',
        maxInputTokens: 300_000,
        maxOutputTokens: 100,
        cacheMode: 'included-in-input-no-storage',
      });
      if (!pricing.ok) throw new Error(pricing.reason);
      run.pricing = {
        version: 'token-v1',
        inputUsdPerMillion: pricing.value.inputUsdPerMillion,
        outputUsdPerMillion: pricing.value.outputUsdPerMillion,
        policy: { ...pricing.value, sourceUrls: [...pricing.value.sourceUrls] },
      };
      vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
      const transport = bindStrictPreparedHttpTransport(run, key);
      const request = transport.prepare(params, { tokensPerByte: 1, framingTokens: 100 });
      if (request.costUpperBoundUsd === null) throw new Error('Expected direct bound');
      input = violation === 'input' ? request.inputTokenUpperBound + 1 : 1;
      if (violation === 'cost') reportedCost = String(request.costUpperBoundUsd + 1);
      await expect(transport.callPrepared(request)).rejects.toMatchObject({
        message: `Provider ${violation === 'input' ? 'usage exceeded the prepared input' : 'cost exceeded the prepared'} bound`,
        costUsd: Number(reportedCost),
      });
      await transport.close();
    },
  );

  it.each([
    ['openai', 'gpt-6-astra'],
    ['anthropic', 'claude-opus-5-5'],
  ] as const)(
    'accounts for one completed %s compatibility request using frozen pricing',
    async (provider, model) => {
      let requests = 0;
      let body = '';
      const baseUrl = await server((request, response) => {
        requests++;
        expect(request.method).toBe('POST');
        expect(request.url).toBe('/v1/chat/completions');
        expect(request.headers.authorization).toBe(`Bearer ${key}`);
        expect(request.headers['content-type']).toBe('application/json');
        request.on('data', (chunk: Buffer) => {
          body += chunk.toString();
        });
        request.on('end', () => {
          response.end(
            JSON.stringify({
              model,
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
              usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
            }),
          );
        });
      });
      const run = snapshot(baseUrl);
      run.provider.provider = provider;
      run.provider.model = model;
      run.provider.maxTokensField = provider === 'openai' ? 'max_completion_tokens' : 'max_tokens';
      run.provider.credentialScope = deriveStrictProviderCredentialScope({
        provider,
        baseUrl,
        apiKey: key,
      });
      const result = freezeStrictV2Pricing({
        provider,
        model,
        validFrom: '2026-10-25',
        validThrough: '2027-01-23',
        maxInputTokens: 300_000,
        maxOutputTokens: 100,
        cacheMode: 'included-in-input-no-storage',
      });
      if (!result.ok) throw new Error(result.reason);
      expect(() => bindStrictHttpTransport(run, key)).toThrow('pricing policy');
      run.pricing = {
        version: 'token-v1',
        inputUsdPerMillion: result.value.inputUsdPerMillion,
        outputUsdPerMillion: result.value.outputUsdPerMillion,
        policy: { ...result.value, sourceUrls: [...result.value.sourceUrls] },
      };
      vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
      const transport = bindStrictHttpTransport(run, key);
      expect(() => bindStrictHttpTransport(run, 'wrong-key')).toThrow();
      run.provider.model = 'changed';
      run.pricing.inputUsdPerMillion = 0;
      const call = await callDrained(transport, params);
      expect(call).toMatchObject({
        content: 'ok',
        tokens: { input: 100, output: 50, total: 150, source: 'provider' },
        costComplete: true,
      });
      expect(call.costUsd).toBeGreaterThan(0);
      expect(JSON.parse(body)).toMatchObject({
        model,
        [provider === 'openai' ? 'max_completion_tokens' : 'max_tokens']: 100,
        messages: [
          { role: 'system', content: expect.any(String) },
          { role: 'user', content: 'private facts' },
        ],
      });
      if (provider === 'anthropic') {
        expect(JSON.parse(body)).not.toHaveProperty('temperature');
        expect(JSON.parse(body)).not.toHaveProperty('response_format');
        expect(JSON.parse(body)).not.toHaveProperty('stream');
      }
      expect(requests).toBe(1);
    },
  );

  it.each([
    ['openai', 'gpt-6-astra'],
    ['anthropic', 'claude-opus-5-5'],
  ] as const)(
    'rejects missing or mismatched %s response models without retrying',
    async (provider, model) => {
      let requests = 0;
      let responseModel: unknown;
      const baseUrl = await server((_request, response) => {
        requests++;
        response.writeHead(200, { 'x-litellm-response-cost': '0.12' });
        response.end(
          JSON.stringify({
            model: responseModel,
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      });
      const run = snapshot(baseUrl);
      run.provider.provider = provider;
      run.provider.model = model;
      run.provider.maxTokensField = provider === 'openai' ? 'max_completion_tokens' : 'max_tokens';
      run.provider.credentialScope = deriveStrictProviderCredentialScope({
        provider,
        baseUrl,
        apiKey: key,
      });
      const pricing = freezeStrictV2Pricing({
        provider,
        model,
        validFrom: '2026-10-25',
        validThrough: '2027-01-23',
        maxInputTokens: 300_000,
        maxOutputTokens: 100,
        cacheMode: 'included-in-input-no-storage',
      });
      if (!pricing.ok) throw new Error(pricing.reason);
      run.pricing = {
        version: 'token-v1',
        inputUsdPerMillion: pricing.value.inputUsdPerMillion,
        outputUsdPerMillion: pricing.value.outputUsdPerMillion,
        policy: { ...pricing.value, sourceUrls: [...pricing.value.sourceUrls] },
      };
      vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
      const transport = bindStrictHttpTransport(run, key);
      for (const value of [undefined, null, '', 'another-model', `${model}-20261115`, 123]) {
        responseModel = value;
        await expect(callDrained(transport, params)).rejects.toMatchObject({
          message: 'Provider response model does not match frozen pricing',
          costUsd: 0.12,
        });
      }
      expect(requests).toBe(6);
      await transport.close();
      const prepared = bindStrictPreparedHttpTransport(run, key);
      const request = prepared.prepare(params, { tokensPerByte: 1, framingTokens: 100 });
      responseModel = 'another-model';
      await expect(prepared.callPrepared(request)).rejects.toMatchObject({
        message: 'Provider response model does not match frozen pricing',
        costUsd: 0.12,
      });
      await prepared.drain();
      await prepared.close();
      expect(requests).toBe(7);
    },
  );

  it.each([
    { temperature: 0.5, extraBody: {} },
    { temperature: 1, extraBody: {} },
    { temperature: null, extraBody: { top_p: 0.99 } },
    { temperature: null, extraBody: { seed: 1 } },
    { temperature: null, extraBody: { frequency_penalty: 0 } },
    { temperature: null, extraBody: { presence_penalty: 0 } },
    { temperature: null, extraBody: { top_k: 1 } },
  ])('refuses Anthropic overrides before dispatch: %o', async (overrides) => {
    let requests = 0;
    const baseUrl = await server((_request, response) => {
      requests++;
      response.end();
    });
    const run = snapshot(baseUrl);
    run.provider.provider = 'anthropic';
    run.provider.credentialScope = deriveStrictProviderCredentialScope({
      provider: 'anthropic',
      baseUrl,
      apiKey: key,
    });
    Object.assign(run.provider, overrides);
    expect(() => bindStrictHttpTransport(run, key)).toThrow('Unsupported Anthropic');
    expect(requests).toBe(0);
  });

  it('rejects invalid or expired direct-provider pricing before sending', async () => {
    let requests = 0;
    const baseUrl = await server((_request, response) => {
      requests++;
      response.end();
    });
    const run = snapshot(baseUrl);
    run.provider.provider = 'openai';
    run.provider.model = 'gpt-6-astra';
    run.provider.credentialScope = deriveStrictProviderCredentialScope({
      provider: 'openai',
      baseUrl,
      apiKey: key,
    });
    const result = freezeStrictV2Pricing({
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: '2026-10-25',
      validThrough: '2026-10-25',
      maxInputTokens: 300_000,
      maxOutputTokens: 100,
      cacheMode: 'included-in-input-no-storage',
    });
    if (!result.ok) throw new Error(result.reason);
    run.pricing = {
      version: 'token-v1',
      inputUsdPerMillion: result.value.inputUsdPerMillion,
      outputUsdPerMillion: result.value.outputUsdPerMillion,
      policy: { ...result.value, sourceUrls: [...result.value.sourceUrls] },
    };
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
    await expect(callDrained(bindStrictHttpTransport(run, key), params)).rejects.toThrow(
      'pricing policy unavailable',
    );
    run.pricing.inputUsdPerMillion = 0;
    expect(() => bindStrictHttpTransport(run, key)).toThrow('pricing policy');
    expect(requests).toBe(0);
  });

  it.each([
    { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } },
    { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  ])('completes the bounded direct observed-usage estimate: %o', async (usage) => {
    let requests = 0;
    const baseUrl = await server((_request, response) => {
      requests++;
      response.end(
        JSON.stringify({
          model: 'gpt-6-astra',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage,
        }),
      );
    });
    const run = snapshot(baseUrl);
    run.provider.provider = 'openai';
    run.provider.model = 'gpt-6-astra';
    run.provider.credentialScope = deriveStrictProviderCredentialScope({
      provider: 'openai',
      baseUrl,
      apiKey: key,
    });
    const policy = freezeStrictV2Pricing({
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: '2026-10-25',
      validThrough: '2027-01-23',
      maxInputTokens: 300_000,
      maxOutputTokens: 100,
      cacheMode: 'included-in-input-no-storage',
    });
    if (!policy.ok) throw new Error(policy.reason);
    run.pricing = {
      version: 'token-v1',
      inputUsdPerMillion: policy.value.inputUsdPerMillion,
      outputUsdPerMillion: policy.value.outputUsdPerMillion,
      policy: { ...policy.value, sourceUrls: [...policy.value.sourceUrls] },
    };
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
    const result = await callDrained(bindStrictHttpTransport(run, key), params);
    expect(result.costComplete).toBe(true);
    expect(result.costUsd).toBeGreaterThanOrEqual(
      (usage.prompt_tokens * policy.value.inputUsdPerMillion +
        usage.completion_tokens * policy.value.outputUsdPerMillion) /
        1e6,
    );
    expect(requests).toBe(1);
  });

  it.each([
    ['missing usage', undefined, 'stop', 200, 'Incomplete provider response'],
    [
      'malformed usage',
      { prompt_tokens: -1, completion_tokens: 1 },
      'stop',
      200,
      'Incomplete provider response',
    ],
    [
      'unfinished response',
      { prompt_tokens: 1, completion_tokens: 1 },
      'length',
      200,
      'Provider response reached the output limit',
    ],
    [
      'HTTP error',
      { prompt_tokens: 1, completion_tokens: 1 },
      'stop',
      500,
      'Provider returned HTTP 500',
    ],
  ] as const)(
    'keeps direct %s uncertain while retaining reported cost',
    async (_scenario, usage, finishReason, status, message) => {
      const baseUrl = await server((_request, response) => {
        response.writeHead(status, { 'x-litellm-response-cost': '0.12' });
        response.end(
          JSON.stringify({
            model: 'gpt-6-astra',
            choices: [
              { finish_reason: finishReason, message: { role: 'assistant', content: 'ok' } },
            ],
            usage,
          }),
        );
      });
      const run = snapshot(baseUrl);
      run.provider.provider = 'openai';
      run.provider.model = 'gpt-6-astra';
      run.provider.credentialScope = deriveStrictProviderCredentialScope({
        provider: 'openai',
        baseUrl,
        apiKey: key,
      });
      const policy = freezeStrictV2Pricing({
        provider: 'openai',
        model: 'gpt-6-astra',
        validFrom: '2026-10-25',
        validThrough: '2027-01-23',
        maxInputTokens: 300_000,
        maxOutputTokens: 100,
        cacheMode: 'included-in-input-no-storage',
      });
      if (!policy.ok) throw new Error(policy.reason);
      run.pricing = {
        version: 'token-v1',
        inputUsdPerMillion: policy.value.inputUsdPerMillion,
        outputUsdPerMillion: policy.value.outputUsdPerMillion,
        policy: { ...policy.value, sourceUrls: [...policy.value.sourceUrls] },
      };
      vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
      await expect(callDrained(bindStrictHttpTransport(run, key), params)).rejects.toMatchObject({
        message,
        costUsd: 0.12,
      });
    },
  );

  it('rejects direct-provider usage outside the frozen input limit and retains reported cost', async () => {
    let requests = 0;
    const baseUrl = await server((_request, response) => {
      requests++;
      response.writeHead(200, { 'x-litellm-response-cost': '0.12' });
      response.end(
        JSON.stringify({
          model: 'gpt-6-astra',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 11, completion_tokens: 1 },
        }),
      );
    });
    const run = snapshot(baseUrl);
    run.provider.provider = 'openai';
    run.provider.model = 'gpt-6-astra';
    run.provider.credentialScope = deriveStrictProviderCredentialScope({
      provider: 'openai',
      baseUrl,
      apiKey: key,
    });
    const policy = freezeStrictV2Pricing({
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: '2026-10-25',
      validThrough: '2027-01-23',
      maxInputTokens: 10,
      maxOutputTokens: 100,
      cacheMode: 'included-in-input-no-storage',
    });
    if (!policy.ok) throw new Error(policy.reason);
    run.pricing = {
      version: 'token-v1',
      inputUsdPerMillion: policy.value.inputUsdPerMillion,
      outputUsdPerMillion: policy.value.outputUsdPerMillion,
      policy: { ...policy.value, sourceUrls: [...policy.value.sourceUrls] },
    };
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
    await expect(callDrained(bindStrictHttpTransport(run, key), params)).rejects.toMatchObject({
      message: 'Provider usage is outside the frozen pricing policy',
      costUsd: 0.12,
    });
    expect(requests).toBe(1);
  });

  it('prices a direct response arriving after midnight inside the frozen pricing window', async () => {
    const baseUrl = await server((_request, response) => {
      vi.setSystemTime(new Date('2026-11-16T00:00:01Z'));
      response.writeHead(200, { 'x-litellm-response-cost': '0.12' });
      response.end(
        JSON.stringify({
          model: 'gpt-6-astra',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
    });
    const run = snapshot(baseUrl);
    run.provider.provider = 'openai';
    run.provider.model = 'gpt-6-astra';
    run.provider.credentialScope = deriveStrictProviderCredentialScope({
      provider: 'openai',
      baseUrl,
      apiKey: key,
    });
    const policy = freezeStrictV2Pricing({
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: '2026-10-25',
      validThrough: '2027-01-23',
      maxInputTokens: 100,
      maxOutputTokens: 100,
      cacheMode: 'included-in-input-no-storage',
    });
    if (!policy.ok) throw new Error(policy.reason);
    run.pricing = {
      version: 'token-v1',
      inputUsdPerMillion: policy.value.inputUsdPerMillion,
      outputUsdPerMillion: policy.value.outputUsdPerMillion,
      policy: { ...policy.value, sourceUrls: [...policy.value.sourceUrls] },
    };
    vi.setSystemTime(new Date('2026-11-15T23:59:59Z'));
    const settled = await callDrained(bindStrictHttpTransport(run, key), params);
    expect(settled).toMatchObject({ content: 'ok', costUsd: 0.12, costComplete: true });
  });

  it('rejects a direct response arriving after the frozen pricing window', async () => {
    const baseUrl = await server((_request, response) => {
      vi.setSystemTime(new Date('2026-11-16T00:00:01Z'));
      response.writeHead(200, { 'x-litellm-response-cost': '0.12' });
      response.end(
        JSON.stringify({
          model: 'gpt-6-astra',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
    });
    const run = snapshot(baseUrl);
    run.provider.provider = 'openai';
    run.provider.model = 'gpt-6-astra';
    run.provider.credentialScope = deriveStrictProviderCredentialScope({
      provider: 'openai',
      baseUrl,
      apiKey: key,
    });
    const policy = freezeStrictV2Pricing({
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: '2026-11-15',
      validThrough: '2026-11-15',
      maxInputTokens: 100,
      maxOutputTokens: 100,
      cacheMode: 'included-in-input-no-storage',
    });
    if (!policy.ok) throw new Error(policy.reason);
    run.pricing = {
      version: 'token-v1',
      inputUsdPerMillion: policy.value.inputUsdPerMillion,
      outputUsdPerMillion: policy.value.outputUsdPerMillion,
      policy: { ...policy.value, sourceUrls: [...policy.value.sourceUrls] },
    };
    vi.setSystemTime(new Date('2026-11-15T23:59:59Z'));
    await expect(callDrained(bindStrictHttpTransport(run, key), params)).rejects.toMatchObject({
      message: 'Provider response is outside the frozen pricing window',
      costUsd: 0.12,
    });
  });

  it('binds actual credentials and frozen pricing to one request', async () => {
    let requests = 0;
    let requestBody = '';
    const baseUrl = await server((request, response) => {
      requests++;
      expect(request.url).toBe('/v1/chat/completions');
      expect(request.headers.authorization).toBe(`Bearer ${key}`);
      request.on('data', (chunk: Buffer) => {
        requestBody += chunk.toString();
      });
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              { finish_reason: 'stop', message: { role: 'assistant', content: 'simulata' } },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          }),
        );
      });
    });
    const run = snapshot(baseUrl);
    expect(() => bindStrictHttpTransport(run, 'wrong-key')).toThrow();
    const transport = bindStrictHttpTransport(run, key);
    run.pricing.inputUsdPerMillion = 100;
    run.provider.model = 'changed';
    const result = await callDrained(transport, params);
    expect(result).toEqual({
      content: 'simulata',
      isAiGenerated: true,
      tokens: { input: 100, output: 50, total: 150, source: 'provider' },
      costUsd: 0.0004,
      costComplete: false,
    });
    expect(JSON.parse(requestBody)).toMatchObject({
      model: 'test-model',
      messages: [{ role: 'system' }, { role: 'user', content: 'private facts' }],
      max_tokens: 100,
    });
    expect(requests).toBe(1);
  });

  it('does not follow redirects or retry server errors and retains reported failed-call cost', async () => {
    let redirected = 0;
    const destination = await server((_request, response) => {
      redirected++;
      response.end('unexpected');
    });
    let attempts = 0;
    const baseUrl = await server((_request, response) => {
      attempts++;
      response.writeHead(attempts === 1 ? 307 : 503, {
        location: `${destination}/chat/completions`,
        'x-litellm-response-cost': '0.25',
      });
      response.end('failed');
    });
    const transport = bindStrictHttpTransport(snapshot(baseUrl), key);
    await expect(callDrained(transport, params)).rejects.toMatchObject({
      status: 307,
      costUsd: 0.25,
    });
    expect(attempts).toBe(1);
    expect(redirected).toBe(0);
    await expect(callDrained(transport, params)).rejects.toMatchObject({
      status: 503,
      costUsd: 0.25,
    });
    expect(attempts).toBe(2);
  });

  it.each(['0x10', '0b10', '0o10', '-0', '1e-9999', 'Infinity', '0.1, 0.2'])(
    'does not record malformed or underflowed reported cost %s as known',
    async (cost) => {
      const baseUrl = await server((_request, response) => {
        response.writeHead(503, { 'x-litellm-response-cost': cost });
        response.end('failed');
      });
      await expect(
        callDrained(bindStrictHttpTransport(snapshot(baseUrl), key), params),
      ).rejects.toMatchObject({ status: 503, costUsd: undefined });
    },
  );

  it.each([
    ['0', 0],
    ['.125', 0.125],
    ['1e-3', 0.001],
  ])('retains valid decimal reported cost %s', async (cost, expected) => {
    const baseUrl = await server((_request, response) => {
      response.writeHead(503, { 'x-litellm-response-cost': cost });
      response.end('failed');
    });
    await expect(
      callDrained(bindStrictHttpTransport(snapshot(baseUrl), key), params),
    ).rejects.toMatchObject({ status: 503, costUsd: expected });
  });

  it('treats duplicate cost headers as ambiguous rather than selecting one', async () => {
    const baseUrl = await server((_request, response) => {
      response.writeHead(503, ['x-litellm-response-cost', '0.1', 'X-LiteLLM-Response-Cost', '0.2']);
      response.end('failed');
    });
    await expect(
      callDrained(bindStrictHttpTransport(snapshot(baseUrl), key), params),
    ).rejects.toMatchObject({ status: 503, costUsd: undefined });
  });

  it('rejects truncated output without retrying and retains the reported cost', async () => {
    let requests = 0;
    const baseUrl = await server((_request, response) => {
      requests++;
      response.writeHead(200, { 'x-litellm-response-cost': '0.25' });
      response.end(
        JSON.stringify({
          choices: [{ finish_reason: 'length', message: { content: 'partial act' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    });
    await expect(
      callDrained(bindStrictHttpTransport(snapshot(baseUrl), key), params),
    ).rejects.toMatchObject({
      message: 'Provider response reached the output limit',
      costUsd: 0.25,
    });
    expect(requests).toBe(1);
  });

  it('rejects reported output beyond the requested limit without losing reported cost', async () => {
    let requests = 0;
    const baseUrl = await server((_request, response) => {
      requests++;
      response.writeHead(200, { 'x-litellm-response-cost': '0.25' });
      response.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 10, completion_tokens: 101 },
        }),
      );
    });
    await expect(
      callDrained(bindStrictHttpTransport(snapshot(baseUrl), key), params),
    ).rejects.toMatchObject({
      message: 'Provider usage exceeded the output limit',
      costUsd: 0.25,
    });
    expect(requests).toBe(1);
  });

  it('accepts reported output exactly at the requested limit', async () => {
    const baseUrl = await server((_request, response) => {
      response.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 10, completion_tokens: 100 },
        }),
      );
    });
    await expect(
      callDrained(bindStrictHttpTransport(snapshot(baseUrl), key), params),
    ).resolves.toMatchObject({ tokens: { output: 100 }, costComplete: false });
  });

  it('refuses oversized UTF-8 request bodies before opening a connection', async () => {
    let requests = 0;
    const baseUrl = await server((_request, response) => {
      requests++;
      response.end();
    });
    const transport = bindStrictHttpTransport(snapshot(baseUrl), key);
    await expect(
      callDrained(transport, { ...params, prompt: 'é'.repeat(8 * 1024 * 1024) }),
    ).rejects.toThrow('Strict provider request exceeded size limit');
    expect(requests).toBe(0);
    await transport.close();
  });

  it('waits for a locally closed request and forbids overlapping calls', async () => {
    let respond!: () => void;
    let received!: () => void;
    const entered = new Promise<void>((resolve) => {
      received = resolve;
    });
    const baseUrl = await server((_request, response) => {
      respond = () =>
        response.end(
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        );
      received();
    });
    const transport = bindStrictHttpTransport(snapshot(baseUrl), key);
    const call = transport.callOnce(params);
    await entered;
    await expect(transport.callOnce(params)).rejects.toThrow('active call');
    let drained = false;
    const drain = transport.drain().then(() => {
      drained = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(drained).toBe(false);
    respond();
    await call;
    await drain;
    expect(drained).toBe(true);
  });

  it('closes dispatch synchronously and waits for the live socket before resolving', async () => {
    let respond!: () => void;
    let received!: () => void;
    let requests = 0;
    const entered = new Promise<void>((resolve) => {
      received = resolve;
    });
    const baseUrl = await server((_request, response) => {
      requests++;
      respond = () =>
        response.end(
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        );
      received();
    });
    const transport = bindStrictHttpTransport(snapshot(baseUrl), key);
    const call = transport.callOnce(params);
    await entered;
    let closed = false;
    const closing = transport.close().then(() => {
      closed = true;
    });
    await expect(transport.callOnce(params)).rejects.toThrow('closed');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);
    respond();
    await call;
    await closing;
    await transport.close();
    await expect(transport.callOnce(params)).rejects.toThrow('closed');
    expect(requests).toBe(1);
  });

  it('keeps dispatch closed when an in-flight request fails', async () => {
    let received!: () => void;
    let response!: ServerResponse;
    let requests = 0;
    const entered = new Promise<void>((resolve) => {
      received = resolve;
    });
    const baseUrl = await server((_request, incoming) => {
      requests++;
      response = incoming;
      received();
    });
    const transport = bindStrictHttpTransport(snapshot(baseUrl), key);
    const call = transport.callOnce(params);
    const failure = expect(call).rejects.toThrow();
    await entered;
    const closing = transport.close();
    response.socket?.destroy();
    await failure;
    await closing;
    await expect(transport.callOnce(params)).rejects.toThrow('closed');
    expect(requests).toBe(1);
  });

  it.each([
    { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] },
    {
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: -1, completion_tokens: 1 },
    },
    {
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 9 },
    },
  ])('fails closed on missing or malformed usage', async (body) => {
    const baseUrl = await server((_request, response) => response.end(JSON.stringify(body)));
    const transport = bindStrictHttpTransport(snapshot(baseUrl), key);
    await expect(callDrained(transport, params)).rejects.toThrow('Incomplete provider response');
  });

  it.each([
    { prompt_tokens_details: { cached_tokens: -1 } },
    { prompt_tokens_details: { cached_tokens: 11 } },
    { prompt_tokens_details: { cached_tokens: '1' } },
    { completion_tokens_details: { reasoning_tokens: 6 } },
    { completion_tokens_details: [] },
  ])('rejects malformed usage details while retaining reported cost', async (details) => {
    const baseUrl = await server((_request, response) => {
      response.writeHead(200, { 'x-litellm-response-cost': '0.25' });
      response.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, ...details },
        }),
      );
    });
    await expect(
      callDrained(bindStrictHttpTransport(snapshot(baseUrl), key), params),
    ).rejects.toMatchObject({
      message: 'Incomplete provider response',
      costUsd: 0.25,
    });
  });

  it('never treats cached usage or a proxy-reported cost as complete', async () => {
    const baseUrl = await server((_request, response) => {
      response.writeHead(200, { 'x-litellm-response-cost': '0.25' });
      response.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            prompt_tokens_details: { cached_tokens: 4 },
            completion_tokens_details: { reasoning_tokens: 3 },
          },
        }),
      );
    });
    await expect(
      callDrained(bindStrictHttpTransport(snapshot(baseUrl), key), params),
    ).resolves.toMatchObject({
      costUsd: 0.25,
      costComplete: false,
    });
  });

  it('rejects non-object choices without losing reported cost', async () => {
    const baseUrl = await server((_request, response) => {
      response.writeHead(200, { 'x-litellm-response-cost': '0.12' });
      response.end(JSON.stringify({ choices: [null], usage: {} }));
    });
    await expect(
      callDrained(bindStrictHttpTransport(snapshot(baseUrl), key), params),
    ).rejects.toMatchObject({
      message: 'Provider response did not complete a text answer',
      costUsd: 0.12,
    });
  });

  it.each([
    { finish_reason: undefined, message: { role: 'assistant', content: 'partial' } },
    { finish_reason: null, message: { role: 'assistant', content: 'partial' } },
    { finish_reason: 'content_filter', message: { role: 'assistant', content: 'partial' } },
    { finish_reason: 'tool_calls', message: { role: 'assistant', content: 'partial' } },
    { finish_reason: 'future_reason', message: { role: 'assistant', content: 'partial' } },
    { finish_reason: 'stop', message: { role: 'user', content: 'partial' } },
    { finish_reason: 'stop', message: { role: 'assistant', content: 'partial', refusal: 'no' } },
    { finish_reason: 'stop', message: { role: 'assistant', content: 'partial', tool_calls: [] } },
    {
      finish_reason: 'stop',
      message: { role: 'assistant', content: 'partial', function_call: {} },
    },
  ])('rejects nonterminal or non-text answers without retries or losing cost', async (choice) => {
    let requests = 0;
    const baseUrl = await server((_request, response) => {
      requests++;
      response.writeHead(200, { 'x-litellm-response-cost': '0.12' });
      response.end(
        JSON.stringify({
          choices: [choice],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    });
    await expect(
      callDrained(bindStrictHttpTransport(snapshot(baseUrl), key), params),
    ).rejects.toMatchObject({
      message: 'Provider response did not complete a text answer',
      costUsd: 0.12,
    });
    expect(requests).toBe(1);
  });

  it.each([
    { choices: [] },
    {
      choices: [
        { finish_reason: 'stop', message: { role: 'assistant', content: 'first' } },
        { finish_reason: 'stop', message: { role: 'assistant', content: 'second' } },
      ],
    },
    {
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      error: {},
    },
  ])('rejects ambiguous response envelopes while retaining cost', async (envelope) => {
    const baseUrl = await server((_request, response) => {
      response.writeHead(200, { 'x-litellm-response-cost': '0.12' });
      response.end(
        JSON.stringify({
          ...envelope,
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    });
    await expect(
      callDrained(bindStrictHttpTransport(snapshot(baseUrl), key), params),
    ).rejects.toMatchObject({
      message: 'Provider response did not complete a text answer',
      costUsd: 0.12,
    });
  });

  it('treats truncated responses as ambiguous while retaining the reported lower bound', async () => {
    const baseUrl = await server((_request, response) => {
      response.writeHead(200, { 'content-length': '1000', 'x-litellm-response-cost': '0.12' });
      response.write('partial');
      setImmediate(() => response.socket?.destroy());
    });
    const transport = bindStrictHttpTransport(snapshot(baseUrl), key);
    await expect(callDrained(transport, params)).rejects.toMatchObject({ costUsd: 0.12 });
  });

  it('enforces an absolute deadline even when response data keeps arriving', async () => {
    const baseUrl = await server((_request, response) => {
      response.writeHead(200, { 'x-litellm-response-cost': '0.03' });
      response.write('partial');
      const timer = setInterval(() => response.write('more'), 10);
      response.on('close', () => clearInterval(timer));
    });
    const run = snapshot(baseUrl);
    run.provider.timeoutMs = 100;
    await expect(callDrained(bindStrictHttpTransport(run, key), params)).rejects.toMatchObject({
      message: 'Strict provider request timed out',
      costUsd: 0.03,
    });
  });

  it('rejects streaming, unsafe request overrides, and invalid frozen prices before sending', async () => {
    const baseUrl = await server((_request, response) => response.end());
    const run = snapshot(baseUrl);
    run.provider.stream = true;
    expect(() => bindStrictHttpTransport(run, key)).toThrow();
    run.provider.stream = false;
    run.provider.extraBody = { model: 'override' };
    expect(() => bindStrictHttpTransport(run, key)).toThrow();
    run.provider.extraBody = {};
    run.pricing.inputUsdPerMillion = -1;
    expect(() => bindStrictHttpTransport(run, key)).toThrow();
  });
});
