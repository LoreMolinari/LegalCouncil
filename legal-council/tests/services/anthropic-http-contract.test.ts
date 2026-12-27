import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExtractionProvider } from '../../src/services/drafting-provider.js';
import { modelFromSettings } from '../../src/services/run-providers.js';
import type { ConfigReading } from '../../src/services/settings.js';

const key = 'sk-ant-test';
const model = 'claude-sonnet-5-5';
const endpoint = 'https://api.anthropic.com/v1/chat/completions';
const context = {
  procedureType: 'civil' as const,
  userRole: 'attore' as const,
  documents: [],
  outputLanguage: 'it' as const,
};
const params = { role: 'judge', tier: 1, prompt: 'private facts', schema: 'judgment' };
const savedKey = process.env.ANTHROPIC_API_KEY;

function stub(response: Response) {
  const fetchStub = vi.fn(async (_url: string, _init: RequestInit) => response);
  vi.stubGlobal('fetch', fetchStub);
  return fetchStub;
}

function assertRequest(fetchStub: ReturnType<typeof stub>) {
  expect(fetchStub).toHaveBeenCalledTimes(1);
  const [url, request] = fetchStub.mock.calls[0]!;
  expect(url).toBe(endpoint);
  expect(request.method).toBe('POST');
  expect(request.headers).toMatchObject({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`,
  });
  const body = JSON.parse(String(request.body));
  expect(body.model).toBe(model);
  expect(body.messages).toEqual([
    { role: 'system', content: expect.any(String) },
    { role: 'user', content: expect.any(String) },
  ]);
  expect(body).not.toHaveProperty('temperature');
  expect(body).not.toHaveProperty('response_format');
  return body;
}

afterEach(() => {
  vi.unstubAllGlobals();
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
});

describe('Anthropic OpenAI-compatible HTTP contract', () => {
  it('drafts using a non-streaming compatible response', async () => {
    const fetchStub = stub(
      Response.json({
        choices: [
          { message: { role: 'assistant', content: '{"facts":[]}' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
      }),
    );
    const provider = new ExtractionProvider({
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      model,
      apiKey: key,
    });
    expect(await provider.extract(context)).toBe('{"facts":[]}');
    const body = assertRequest(fetchStub);
    expect(body.max_tokens).toBe(16384);
    expect(body).not.toHaveProperty('stream');
  });

  it('streams run text and consumes the final usage chunk', async () => {
    const events = [
      { choices: [{ delta: { role: 'assistant', content: '' }, finish_reason: null }] },
      { choices: [{ delta: { content: 'Atto ' }, finish_reason: null }] },
      { choices: [{ delta: { content: 'simulato.' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
    ];
    const response = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`;
    const fetchStub = stub(
      new Response(response, { headers: { 'content-type': 'text/event-stream' } }),
    );
    process.env.ANTHROPIC_API_KEY = key;
    const config = (value: string): ConfigReading => ({ value, source: 'stored' });
    const provider = modelFromSettings({
      default_provider: config('anthropic'),
      default_model: config(model),
      litellm_base_url: config(''),
    });
    const result = await provider.callAgent(params);
    const body = assertRequest(fetchStub);
    expect(body).toMatchObject({
      max_tokens: 4096,
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(body.messages[1].content).toBe('private facts');
    expect(result).toMatchObject({
      content: 'Atto simulato.',
      tokens: { input: 100, output: 20, total: 120, source: 'provider' },
    });
    expect(result.costUsd).toBeGreaterThan(0);
  });

  it('rejects an output-limited Anthropic compatibility response', async () => {
    stub(
      Response.json({
        choices: [{ message: { role: 'assistant', content: 'partial' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
      }),
    );
    const provider = new ExtractionProvider({
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      model,
      apiKey: key,
    });
    await expect(provider.extract(context)).rejects.toThrow('truncated completion');
  });
});
