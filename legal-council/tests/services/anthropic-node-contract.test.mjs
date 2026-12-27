import assert from 'node:assert/strict';
import http from 'node:http';
import { after, afterEach, test } from 'node:test';
import { ExtractionProvider } from '../../src/services/drafting-provider.js';
import { modelFromSettings } from '../../src/services/run-providers.js';
import { bindStrictHttpTransport } from '../../src/services/strict-http-transport.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import { freezeStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';

const originalFetch = globalThis.fetch;
const originalKey = process.env.ANTHROPIC_API_KEY;
const key = 'sk-ant-test';
const model = 'claude-sonnet-5-5';
const servers = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = originalKey;
});

after(async () => {
  await Promise.all(
    servers.map(
      (server) =>
        new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    ),
  );
});

function fetchResponse(response) {
  const calls = [];
  globalThis.fetch = async (url, request) => {
    calls.push({ url, request });
    return response;
  };
  return calls;
}

function inspect(calls) {
  assert.equal(calls.length, 1);
  const { url, request } = calls[0];
  assert.equal(url, 'https://api.anthropic.com/v1/chat/completions');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.Authorization, `Bearer ${key}`);
  assert.equal(request.headers['Content-Type'], 'application/json');
  const body = JSON.parse(request.body);
  assert.equal(body.model, model);
  assert.deepEqual(
    body.messages.map((message) => message.role),
    ['system', 'user'],
  );
  assert.equal(body.temperature, undefined);
  assert.equal(body.response_format, undefined);
  return body;
}

const context = { procedureType: 'civil', userRole: 'attore', documents: [], outputLanguage: 'it' };
const params = { role: 'judge', tier: 1, prompt: 'private facts', schema: 'judgment' };
const extraction = () =>
  new ExtractionProvider({
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    model,
    apiKey: key,
  });

test('Anthropic drafting sends a non-streaming compatibility request', async () => {
  const calls = fetchResponse(
    Response.json({
      choices: [{ message: { role: 'assistant', content: '{"facts":[]}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
    }),
  );
  assert.equal(await extraction().extract(context), '{"facts":[]}');
  const body = inspect(calls);
  assert.equal(body.max_tokens, 16384);
  assert.equal(body.stream, undefined);
});

test('Anthropic run streams text and usage through the compatibility API', async () => {
  const events = [
    { choices: [{ delta: { content: 'Atto ' }, finish_reason: null }] },
    { choices: [{ delta: { content: 'simulato.' }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
  ];
  const stream = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`;
  const calls = fetchResponse(new Response(stream));
  process.env.ANTHROPIC_API_KEY = key;
  const config = (value) => ({ value, source: 'stored' });
  const provider = modelFromSettings({
    default_provider: config('anthropic'),
    default_model: config(model),
    litellm_base_url: config(''),
  });
  const result = await provider.callAgent(params);
  const body = inspect(calls);
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.messages[1].content, params.prompt);
  assert.equal(result.content, 'Atto simulato.');
  assert.deepEqual(result.tokens, { input: 100, output: 20, total: 120, source: 'provider' });
  assert.ok(result.costUsd > 0);
});

test('Anthropic drafting rejects a length-truncated answer', async () => {
  fetchResponse(
    Response.json({
      choices: [{ message: { role: 'assistant', content: 'partial' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
    }),
  );
  await assert.rejects(extraction().extract(context), /truncated completion/);
});

test('strict Anthropic transport rejects incompatible overrides and sends one compatible request', async () => {
  let requests = 0;
  let received;
  const server = http.createServer((request, response) => {
    requests++;
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      received = {
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks)),
      };
      response.end(
        JSON.stringify({
          model,
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
      );
    });
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const date = new Date().toISOString().slice(0, 10);
  const frozen = freezeStrictV2Pricing({
    provider: 'anthropic',
    model,
    validFrom: date,
    validThrough: date,
    maxInputTokens: 1000,
    maxOutputTokens: 100,
    cacheMode: 'included-in-input-no-storage',
  });
  assert.equal(frozen.ok, true, frozen.reason);
  const provider = {
    provider: 'anthropic',
    baseUrl,
    model,
    maxTokens: 100,
    maxTokensField: 'max_tokens',
    temperature: null,
    stream: false,
    streamUsage: false,
    timeoutMs: 1000,
    extraBody: {},
    credentialScope: deriveStrictProviderCredentialScope({
      provider: 'anthropic',
      baseUrl,
      apiKey: key,
    }),
  };
  const snapshot = {
    provider,
    pricing: {
      version: 'token-v1',
      inputUsdPerMillion: frozen.value.inputUsdPerMillion,
      outputUsdPerMillion: frozen.value.outputUsdPerMillion,
      policy: frozen.value,
    },
  };
  for (const override of [
    { temperature: 0.5 },
    { temperature: 1 },
    { extraBody: { top_p: 0.99 } },
    { extraBody: { seed: 1 } },
  ]) {
    assert.throws(
      () => bindStrictHttpTransport({ ...snapshot, provider: { ...provider, ...override } }, key),
      /Unsupported Anthropic/,
    );
  }
  assert.equal(requests, 0);
  const transport = bindStrictHttpTransport(snapshot, key);
  const result = await transport.callOnce(params);
  await transport.close();
  assert.equal(requests, 1);
  assert.equal(received.method, 'POST');
  assert.equal(received.url, '/v1/chat/completions');
  assert.equal(received.headers.authorization, `Bearer ${key}`);
  assert.equal(received.body.model, model);
  assert.equal(received.body.max_tokens, 100);
  assert.equal(received.body.messages[1].content, params.prompt);
  assert.equal(received.body.temperature, undefined);
  assert.equal(received.body.response_format, undefined);
  assert.equal(received.body.stream, undefined);
  assert.deepEqual(result.tokens, { input: 100, output: 20, total: 120, source: 'provider' });
  assert.equal(result.costComplete, true);
});
