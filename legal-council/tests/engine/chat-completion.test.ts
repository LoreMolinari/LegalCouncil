/**
 * ChatCompletionClient: the request shape, the error excerpt, the empty-completion
 * check and the cost rule. HTTP is faked through fetchImpl; no network calls.
 */

import { describe, it, expect, vi } from 'vitest';
import { ChatCompletionClient, ChatCompletionError } from '../../src/engine/chat-completion.js';
import { streamFetch, sse } from '../helpers/sse-fetch.js';
import { fakeFetch, COMPLETION } from '../helpers/http.js';

const base = { label: 'litellm', baseUrl: 'http://localhost:4000', model: 'team-gpt' };

describe('ChatCompletionClient request', () => {
  it('posts the system and user messages to /chat/completions, trimming trailing slashes', async () => {
    const { impl, captured } = fakeFetch({ body: COMPLETION });
    await new ChatCompletionClient({
      ...base,
      baseUrl: 'http://localhost:4000//',
      fetchImpl: impl,
    }).complete('SYS', 'USER');

    expect(captured[0].url).toBe('http://localhost:4000/chat/completions');
    expect(captured[0].body.messages).toEqual([
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'USER' },
    ]);
    expect(captured[0].body.model).toBe('team-gpt');
  });

  it('sends the bearer token only when a key is set', async () => {
    const withKey = fakeFetch({ body: COMPLETION });
    await new ChatCompletionClient({
      ...base,
      apiKey: 'sk-proxy',
      fetchImpl: withKey.impl,
    }).complete('s', 'u');
    expect(withKey.captured[0].headers.Authorization).toBe('Bearer sk-proxy');

    const noKey = fakeFetch({ body: COMPLETION });
    await new ChatCompletionClient({ ...base, fetchImpl: noKey.impl }).complete('s', 'u');
    expect(noKey.captured[0].headers).not.toHaveProperty('Authorization');
  });

  it('omits temperature and max tokens when they are unset', async () => {
    const { impl, captured } = fakeFetch({ body: COMPLETION });
    await new ChatCompletionClient({ ...base, fetchImpl: impl }).complete('s', 'u');
    expect(captured[0].body).not.toHaveProperty('temperature');
    expect(captured[0].body).not.toHaveProperty('max_tokens');
    expect(captured[0].body).not.toHaveProperty('max_completion_tokens');
  });

  it('sends the output limit under max_tokens by default and under max_completion_tokens when asked', async () => {
    const plain = fakeFetch({ body: COMPLETION });
    await new ChatCompletionClient({ ...base, maxTokens: 100, fetchImpl: plain.impl }).complete(
      's',
      'u',
    );
    expect(plain.captured[0].body.max_tokens).toBe(100);

    const modern = fakeFetch({ body: COMPLETION });
    await new ChatCompletionClient({
      ...base,
      maxTokens: 200,
      maxTokensField: 'max_completion_tokens',
      fetchImpl: modern.impl,
    }).complete('s', 'u');
    expect(modern.captured[0].body.max_completion_tokens).toBe(200);
    expect(modern.captured[0].body).not.toHaveProperty('max_tokens');
  });

  it('sends the temperature when set', async () => {
    const { impl, captured } = fakeFetch({ body: COMPLETION });
    await new ChatCompletionClient({ ...base, temperature: 0.1, fetchImpl: impl }).complete(
      's',
      'u',
    );
    expect(captured[0].body.temperature).toBe(0.1);
  });

  it('adds response_format json_object only in json mode', async () => {
    const off = fakeFetch({ body: COMPLETION });
    await new ChatCompletionClient({ ...base, fetchImpl: off.impl }).complete('s', 'u');
    expect(off.captured[0].body).not.toHaveProperty('response_format');

    const on = fakeFetch({ body: COMPLETION });
    await new ChatCompletionClient({ ...base, jsonMode: true, fetchImpl: on.impl }).complete(
      's',
      'u',
    );
    expect(on.captured[0].body.response_format).toEqual({ type: 'json_object' });
  });

  it('merges extraBody into the request body last, so endpoint-specific fields win', async () => {
    const { impl, captured } = fakeFetch({ body: COMPLETION });
    await new ChatCompletionClient({
      ...base,
      maxTokens: 100,
      extraBody: { chat_template_kwargs: { enable_thinking: false }, max_tokens: 123 },
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(captured[0].body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(captured[0].body.max_tokens).toBe(123);
  });

  it('passes an abort signal so a hung endpoint times out', async () => {
    const { impl, captured } = fakeFetch({ body: COMPLETION });
    await new ChatCompletionClient({ ...base, timeoutMs: 5_000, fetchImpl: impl }).complete(
      's',
      'u',
    );
    expect(captured[0].signal).toBeInstanceOf(AbortSignal);
  });
});

describe('ChatCompletionClient result', () => {
  it('returns the content and the reported token usage', async () => {
    const { impl } = fakeFetch({ body: COMPLETION });
    const result = await new ChatCompletionClient({ ...base, fetchImpl: impl }).complete('s', 'u');
    expect(result.content).toBe('Atto simulato.');
    expect(result.usage).toEqual({ input: 1000, output: 500, total: 1500, source: 'provider' });
  });

  it('parses only the documented OpenAI-compatible cached token subset', async () => {
    const { impl } = fakeFetch({
      body: {
        choices: [{ message: { content: 'ok' } }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 4,
          prompt_tokens_details: { cached_tokens: 40 },
        },
      },
    });
    const result = await new ChatCompletionClient({
      ...base,
      model: 'claude-opus-5-5',
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(result.usage?.cachedInputTokens).toBe(40);
    expect(result.costUsd).toBeCloseTo((60 * 4 + 40 * 0.2 + 4 * 20) / 1_000_000);
  });

  it('rejects an unsafe provider total before exposing it', async () => {
    const { impl } = fakeFetch({
      body: {
        choices: [{ message: { content: 'ok' } }],
        usage: {
          prompt_tokens: 2,
          completion_tokens: 3,
          total_tokens: Number.MAX_SAFE_INTEGER + 1,
        },
      },
    });
    await expect(
      new ChatCompletionClient({ ...base, fetchImpl: impl }).complete('s', 'u'),
    ).rejects.toThrow('malformed token usage');
  });

  it('rejects a malformed cached-token count at the provider boundary', async () => {
    const { impl } = fakeFetch({
      body: {
        choices: [{ message: { content: 'ok' } }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 4,
          prompt_tokens_details: { cached_tokens: 101 },
        },
      },
    });
    await expect(
      new ChatCompletionClient({ ...base, fetchImpl: impl }).complete('s', 'u'),
    ).rejects.toThrow('malformed token usage');
  });

  it('computes the total as input plus output when the endpoint sends no total_tokens', async () => {
    const { impl } = fakeFetch({
      body: {
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 3, completion_tokens: 4 },
      },
    });
    const result = await new ChatCompletionClient({ ...base, fetchImpl: impl }).complete('s', 'u');
    expect(result.usage).toEqual({ input: 3, output: 4, total: 7, source: 'provider' });
  });

  it('estimates missing usage with shared text tokens, Claude text multiplier, and configured output budget', async () => {
    const { impl } = fakeFetch({ body: { choices: [{ message: { content: 'ok' } }] } });
    const result = await new ChatCompletionClient({
      ...base,
      model: 'claude-opus-5-5',
      maxTokens: 777,
      fetchImpl: impl,
    }).complete('sys', 'user');
    expect(result.usage).toEqual({ input: 3, output: 777, total: 780, source: 'estimate' });
    expect(result.costUsd).toBeCloseTo((3 * 4 + 777 * 20) / 1e6);
  });

  it('uses the cost the endpoint reports in x-litellm-response-cost', async () => {
    const { impl } = fakeFetch({
      body: COMPLETION,
      headers: { 'x-litellm-response-cost': '0.0123' },
    });
    const result = await new ChatCompletionClient({ ...base, fetchImpl: impl }).complete('s', 'u');
    expect(result.costUsd).toBe(0.0123);
  });

  it('prices the call from the price table when no cost header is sent, and never at zero for an unknown model', async () => {
    const { impl } = fakeFetch({ body: COMPLETION });
    const result = await new ChatCompletionClient({
      ...base,
      model: 'model-not-in-the-table',
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(result.costUsd).toBeGreaterThan(0);
  });

  it.each(['1.79e308', '1e309'])('counts a reported cost of %s as 1e9 per call', async (cost) => {
    const huge = { 'x-litellm-response-cost': cost };
    const { impl } = sequencedFetch([
      { status: 503, headers: huge },
      { body: COMPLETION, headers: huge },
    ]);
    const result = await new ChatCompletionClient({
      ...base,
      maxRetries: 1,
      baseDelayMs: 1,
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(result.costUsd).toBe(2e9);
  });

  it('falls back to the price table when the reported cost is not a non-negative number', async () => {
    const { impl } = fakeFetch({
      body: COMPLETION,
      headers: { 'x-litellm-response-cost': 'free' },
    });
    const fromTable = await new ChatCompletionClient({
      ...base,
      model: 'gpt-4o-mini',
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(fromTable.costUsd).toBeGreaterThan(0);
  });
});

describe('ChatCompletionClient errors', () => {
  it('names the label and HTTP status on an error response', async () => {
    const { impl } = fakeFetch({
      status: 401,
      body: { error: { message: 'Authentication Error' } },
    });
    await expect(
      new ChatCompletionClient({ ...base, fetchImpl: impl }).complete('s', 'u'),
    ).rejects.toThrow(/^litellm returned HTTP 401: .*Authentication Error/);
  });

  it('keeps the error excerpt to 300 characters on a single line', async () => {
    const longBody = `line one\n\n  line two ${'x'.repeat(1000)}`;
    const { impl } = fakeFetch({ status: 500, text: longBody });
    const error = await new ChatCompletionClient({ ...base, fetchImpl: impl })
      .complete('s', 'u')
      .catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).not.toMatch(/\n/);
    expect(message.startsWith('litellm returned HTTP 500: line one line two ')).toBe(true);
    expect(message.length).toBe('litellm returned HTTP 500: '.length + 300);
  });

  it('omits the excerpt when the error body is empty', async () => {
    const { impl } = fakeFetch({ status: 503, text: '' });
    await expect(
      new ChatCompletionClient({ ...base, fetchImpl: impl }).complete('s', 'u'),
    ).rejects.toThrow(/^litellm returned HTTP 503$/);
  });

  it('fails on an empty or missing completion', async () => {
    const empty = fakeFetch({ body: { choices: [{ message: { content: '   ' } }] } });
    await expect(
      new ChatCompletionClient({ ...base, fetchImpl: empty.impl }).complete('s', 'u'),
    ).rejects.toThrow(/litellm returned an empty completion for model team-gpt/);

    const missing = fakeFetch({ body: { choices: [] } });
    await expect(
      new ChatCompletionClient({ ...base, fetchImpl: missing.impl }).complete('s', 'u'),
    ).rejects.toThrow(/empty completion/);
  });

  it('explains an empty completion that hit the output limit, naming hidden reasoning', async () => {
    const burned = fakeFetch({
      body: {
        choices: [{ finish_reason: 'length', message: { content: '' } }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 512,
          total_tokens: 522,
          completion_tokens_details: { reasoning_tokens: 512 },
        },
      },
    });
    await expect(
      new ChatCompletionClient({ ...base, fetchImpl: burned.impl }).complete('s', 'u'),
    ).rejects.toThrow(
      /the model spent 512 output tokens on hidden reasoning and produced no text. Raise the output limit or disable thinking for this model\./,
    );

    const cut = fakeFetch({
      body: { choices: [{ finish_reason: 'length', message: { content: '' } }] },
    });
    await expect(
      new ChatCompletionClient({ ...base, fetchImpl: cut.impl }).complete('s', 'u'),
    ).rejects.toThrow(
      /the model hit the output limit and produced no text\. Raise the output limit for this model\./,
    );
  });

  it('rejects nonempty completions truncated by the output limit and preserves reported cost', async () => {
    const { impl, captured } = fakeFetch({
      body: { choices: [{ finish_reason: 'length', message: { content: 'Partial text' } }] },
      headers: { 'x-litellm-response-cost': '0.0123' },
    });
    const error = await new ChatCompletionClient({ ...base, fetchImpl: impl })
      .complete('s', 'u')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChatCompletionError);
    expect(error).toMatchObject({
      label: 'litellm',
      status: undefined,
      costUsd: 0.0123,
      message:
        'litellm returned a truncated completion for model team-gpt: the model hit the output limit. Raise the output limit for this model.',
    });
    expect(captured).toHaveLength(1);
  });

  it('throws a ChatCompletionError carrying the label and the HTTP status', async () => {
    const { impl } = fakeFetch({ status: 429, text: 'rate limited' });
    const error = await new ChatCompletionClient({ ...base, fetchImpl: impl })
      .complete('s', 'u')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChatCompletionError);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: 'ChatCompletionError',
      label: 'litellm',
      status: 429,
      message: 'litellm returned HTTP 429: rate limited',
    });
  });

  it('throws a ChatCompletionError without a status for an empty completion', async () => {
    const { impl } = fakeFetch({ body: { choices: [] } });
    const error = await new ChatCompletionClient({ ...base, fetchImpl: impl })
      .complete('s', 'u')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChatCompletionError);
    expect(error).toMatchObject({ label: 'litellm', status: undefined });
  });
});

// ─── Streaming ───────────────────────────────────────────────────────────────
// A run-path call streams: proxies that cut a long silent non-streaming request
// (an empty 502 at about four minutes) pass a stream through. The wire is faked
// here as SSE text; no network calls.

const DELTAS = {
  role: '{"choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}',
  at: '{"choices":[{"index":0,"delta":{"content":"Atto "},"finish_reason":null}]}',
  done: '{"choices":[{"index":0,"delta":{"content":"simulato."},"finish_reason":"stop"}]}',
  usage:
    '{"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":500,"total_tokens":1500}}',
};

describe('ChatCompletionClient streaming', () => {
  it('asks for a stream only when the option is set', async () => {
    const plain = fakeFetch({ body: COMPLETION });
    await new ChatCompletionClient({ ...base, fetchImpl: plain.impl }).complete('s', 'u');
    expect(plain.captured[0].body).not.toHaveProperty('stream');

    const { impl, captured } = streamFetch([sse(DELTAS.role, DELTAS.at, DELTAS.done, '[DONE]')]);
    await new ChatCompletionClient({ ...base, stream: true, fetchImpl: impl }).complete('s', 'u');
    expect(captured[0].body.stream).toBe(true);
    expect(captured[0].body).not.toHaveProperty('stream_options');
  });

  it('adds stream_options.include_usage only when asked', async () => {
    const { impl, captured } = streamFetch([sse(DELTAS.role, DELTAS.done, '[DONE]')]);
    await new ChatCompletionClient({
      ...base,
      stream: true,
      streamUsage: true,
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(captured[0].body.stream_options).toEqual({ include_usage: true });
  });

  it('parses cached input token usage from streamed JSON events', async () => {
    const cached =
      '{"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":40}}}';
    const { impl } = streamFetch([sse(DELTAS.role, DELTAS.done, cached, '[DONE]')]);
    const result = await new ChatCompletionClient({
      ...base,
      model: 'claude-opus-5-5',
      stream: true,
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(result.usage?.cachedInputTokens).toBe(40);
    expect(result.costUsd).toBeCloseTo((60 * 4 + 40 * 0.2 + 4 * 20) / 1e6);
  });

  it('reassembles the deltas and takes the usage from the stream', async () => {
    const { impl } = streamFetch([
      sse(DELTAS.role, DELTAS.at, DELTAS.done, DELTAS.usage, '[DONE]'),
    ]);
    const result = await new ChatCompletionClient({
      ...base,
      stream: true,
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(result.content).toBe('Atto simulato.');
    expect(result.usage).toEqual({ input: 1000, output: 500, total: 1500, source: 'provider' });
  });

  it('reassembles events split across byte boundaries and CRLF line endings', async () => {
    const payload = sse(DELTAS.role, DELTAS.at, DELTAS.done, '[DONE]').replace(/\n/g, '\r\n');
    const slices = payload.match(/[\s\S]{1,7}/g) ?? [];
    const { impl } = streamFetch(slices);
    const result = await new ChatCompletionClient({
      ...base,
      stream: true,
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(result.content).toBe('Atto simulato.');
  });

  it('uses the cost the endpoint reports in x-litellm-response-cost on a stream', async () => {
    const { impl } = streamFetch([sse(DELTAS.done, DELTAS.usage, '[DONE]')], {
      headers: { 'x-litellm-response-cost': '0.0123' },
    });
    const result = await new ChatCompletionClient({
      ...base,
      stream: true,
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(result.costUsd).toBe(0.0123);
  });

  it('accepts a stream that ends with finish_reason and no [DONE]', async () => {
    const { impl } = streamFetch([sse(DELTAS.role, DELTAS.at, DELTAS.done)]);
    const result = await new ChatCompletionClient({
      ...base,
      stream: true,
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(result.content).toBe('Atto simulato.');
  });

  it('names the HTTP status when the stream never starts', async () => {
    const { impl } = streamFetch([], { status: 502 });
    await expect(
      new ChatCompletionClient({ ...base, stream: true, fetchImpl: impl }).complete('s', 'u'),
    ).rejects.toThrow(/^litellm returned HTTP 502$/);
  });

  it('fails when the stream ends before the completion finishes', async () => {
    const { impl } = streamFetch([sse(DELTAS.role, DELTAS.at)]);
    const error = await new ChatCompletionClient({ ...base, stream: true, fetchImpl: impl })
      .complete('s', 'u')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChatCompletionError);
    expect((error as Error).message).toMatch(/litellm stream ended before the completion finished/);
    expect((error as ChatCompletionError).status).toBeUndefined();
  });

  it('fails when the connection drops mid-stream', async () => {
    const { impl } = streamFetch([sse(DELTAS.role, DELTAS.at), new Error('socket hang up')]);
    await expect(
      new ChatCompletionClient({ ...base, stream: true, fetchImpl: impl }).complete('s', 'u'),
    ).rejects.toThrow(/litellm stream failed before completion: socket hang up/);
  });

  it('fails on an error event in the stream', async () => {
    const { impl } = streamFetch([sse('{"error":{"message":"model overloaded"}}')]);
    await expect(
      new ChatCompletionClient({ ...base, stream: true, fetchImpl: impl }).complete('s', 'u'),
    ).rejects.toThrow(/litellm stream error: model overloaded/);
  });

  it('fails when the stream carries no content', async () => {
    const { impl } = streamFetch([sse('[DONE]')]);
    await expect(
      new ChatCompletionClient({ ...base, stream: true, fetchImpl: impl }).complete('s', 'u'),
    ).rejects.toThrow(/litellm returned an empty completion for model team-gpt/);
  });

  it('explains a stream that spent the whole output budget on hidden reasoning', async () => {
    const frames = [
      '{"choices":[{"index":0,"delta":{"reasoning_content":"Let me think this through..."},"finish_reason":null}]}',
      '{"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}',
      '{"choices":[],"usage":{"prompt_tokens":59,"completion_tokens":4096,"total_tokens":4155,"completion_tokens_details":{"reasoning_tokens":4096,"text_tokens":0}}}',
      '[DONE]',
    ];
    const { impl } = streamFetch([sse(...frames)]);
    const error = await new ChatCompletionClient({ ...base, stream: true, fetchImpl: impl })
      .complete('s', 'u')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChatCompletionError);
    expect((error as Error).message).toMatch(
      /the model spent 4096 output tokens on hidden reasoning and produced no text\. Raise the output limit or disable thinking for this model\./,
    );
    expect((error as ChatCompletionError).status).toBeUndefined();
  });

  it('explains a stream that hit the output limit before any text', async () => {
    const frames = [
      '{"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}',
      '{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":64,"total_tokens":74}}',
      '[DONE]',
    ];
    const { impl } = streamFetch([sse(...frames)]);
    await expect(
      new ChatCompletionClient({ ...base, stream: true, fetchImpl: impl }).complete('s', 'u'),
    ).rejects.toThrow(
      /the model hit the output limit and produced no text\. Raise the output limit for this model\./,
    );
  });

  it('rejects nonempty streams truncated by the output limit and preserves reported cost', async () => {
    const cut = '{"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}';
    const { impl, captured } = streamFetch([sse(DELTAS.at, cut, DELTAS.usage, '[DONE]')], {
      headers: { 'x-litellm-response-cost': '0.0123' },
    });
    const error = await new ChatCompletionClient({ ...base, stream: true, fetchImpl: impl })
      .complete('s', 'u')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChatCompletionError);
    expect(error).toMatchObject({
      label: 'litellm',
      status: undefined,
      costUsd: 0.0123,
      message:
        'litellm returned a truncated completion for model team-gpt: the model hit the output limit. Raise the output limit for this model.',
    });
    expect(captured).toHaveLength(1);
  });
});

// ─── Retry / backoff ─────────────────────────────────────────────────────────
// A provider call retries on 429/5xx/network errors only before any body is consumed,
// folds a failed attempt's reported cost into the result, honours Retry-After, and
// never retries a stream once it has started.

/** A fetch double that returns responses in sequence (last one repeats). */
function sequencedFetch(
  responses: Array<{
    status?: number;
    body?: unknown;
    text?: string;
    headers?: Record<string, string>;
  }>,
) {
  let i = 0;
  const captured: Array<{
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    captured.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)),
    });
    const r = responses[Math.min(i, responses.length - 1)];
    i += 1;
    const payload = r.text ?? JSON.stringify(r.body ?? {});
    return new Response(payload, { status: r.status ?? 200, headers: r.headers });
  }) as unknown as typeof fetch;
  return { impl, captured };
}

describe('ChatCompletionClient retry', () => {
  it('retries a 429 and succeeds on the next attempt, folding the failed attempt cost into one result', async () => {
    const { impl } = sequencedFetch([
      {
        status: 429,
        body: { error: { message: 'rate limited' } },
        headers: { 'x-litellm-response-cost': '0.001' },
      },
      { body: COMPLETION, headers: { 'x-litellm-response-cost': '0.01' } },
    ]);
    const backoffs: Array<{ attempt: number; delayMs: number; reason: string }> = [];
    const result = await new ChatCompletionClient({
      ...base,
      maxRetries: 3,
      baseDelayMs: 1,
      fetchImpl: impl,
      onBackoff: (info) => backoffs.push(info),
    }).complete('s', 'u');
    // Both cost headers: the failed 429 attempt plus the successful call.
    expect(result.costUsd).toBe(0.011);
    expect(backoffs).toHaveLength(1);
    expect(backoffs[0].reason).toBe('HTTP 429');
    // The run path records this single returned cost as one cost event.
  });

  it('does not retry a non-transient error status', async () => {
    const { impl } = sequencedFetch([
      { status: 401, text: 'denied' },
      { status: 200, body: COMPLETION },
    ]);
    await expect(
      new ChatCompletionClient({ ...base, maxRetries: 3, fetchImpl: impl }).complete('s', 'u'),
    ).rejects.toThrow(/^litellm returned HTTP 401/);
  });

  it('honours the Retry-After header as the backoff delay', async () => {
    const { impl } = sequencedFetch([
      { status: 503, text: 'busy', headers: { 'retry-after': '2' } },
      { status: 200, body: COMPLETION },
    ]);
    let delay: number | undefined;
    const result = await new ChatCompletionClient({
      ...base,
      maxRetries: 3,
      fetchImpl: impl,
      onBackoff: (info) => (delay = info.delayMs),
    }).complete('s', 'u');
    expect(delay).toBe(2000); // Retry-After: 2 seconds
    expect(result.content).toBe('Atto simulato.');
  });

  it('caps Retry-After at MAX_BACKOFF_DELAY_MS (60s)', async () => {
    vi.useFakeTimers();
    try {
      const { impl } = sequencedFetch([
        { status: 429, text: 'rate limited', headers: { 'retry-after': '300' } },
        { status: 200, body: COMPLETION },
      ]);
      let delay: number | undefined;
      const promise = new ChatCompletionClient({
        ...base,
        maxRetries: 2,
        fetchImpl: impl,
        onBackoff: (info) => (delay = info.delayMs),
      }).complete('s', 'u');
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await promise;
      expect(delay).toBe(60_000);
      expect(result.content).toBe('Atto simulato.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a 5xx before reading the body', async () => {
    const { impl } = sequencedFetch([
      { status: 502, text: 'bad gateway' },
      { status: 200, body: COMPLETION },
    ]);
    const result = await new ChatCompletionClient({
      ...base,
      maxRetries: 3,
      baseDelayMs: 1,
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(result.content).toBe('Atto simulato.');
  });

  it('retries a network error before any body is consumed', async () => {
    let calls = 0;
    const impl = (async (_url: string, _init: RequestInit) => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      return new Response(JSON.stringify(COMPLETION), { status: 200 });
    }) as unknown as typeof fetch;
    const result = await new ChatCompletionClient({
      ...base,
      maxRetries: 3,
      baseDelayMs: 1,
      fetchImpl: impl,
    }).complete('s', 'u');
    expect(calls).toBe(2);
    expect(result.content).toBe('Atto simulato.');
  });

  it('surfaces the final transport failure once retries are exhausted', async () => {
    const impl = (async (_url: string, _init: RequestInit) => {
      throw new TypeError('socket hung up');
    }) as unknown as typeof fetch;
    await expect(
      new ChatCompletionClient({
        ...base,
        maxRetries: 1,
        baseDelayMs: 1,
        fetchImpl: impl,
      }).complete('s', 'u'),
    ).rejects.toThrow(/litellm request failed: socket hung up/);
  });

  it('redacts a key that a transport failure quotes', async () => {
    const impl = (async () => {
      throw new TypeError('bad header Bearer proxy!SecretTail12345');
    }) as unknown as typeof fetch;
    const failure = await new ChatCompletionClient({ ...base, fetchImpl: impl })
      .complete('s', 'u')
      .catch((err: unknown) => String(err));
    expect(failure).toContain('bad header [redacted]');
    expect(failure).not.toContain('SecretTail');
  });

  it.each([false, true])('redacts a key in a body read failure (streaming: %s)', async (stream) => {
    const body = new ReadableStream({
      pull: (controller) => controller.error(new Error('reset; sent Bearer proxy!SecretTail12345')),
    });
    const impl = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
    const failure = await new ChatCompletionClient({ ...base, stream, fetchImpl: impl })
      .complete('s', 'u')
      .catch((err: unknown) => String(err));
    expect(failure).toContain('[redacted]');
    expect(failure).not.toContain('SecretTail');
  });

  it('never retries after a stream has started emitting, even on a mid-stream failure', async () => {
    // The provider answers 200 and begins streaming a delta, then the connection fails.
    const { impl, captured } = streamFetch([
      sse(DELTAS.role, DELTAS.at),
      new Error('connection reset by peer'),
    ]);
    const error = await new ChatCompletionClient({
      ...base,
      stream: true,
      maxRetries: 3,
      baseDelayMs: 1,
      fetchImpl: impl,
    })
      .complete('s', 'u')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChatCompletionError);
    expect((error as Error).message).toMatch(/stream failed before completion/);
    // Only one HTTP attempt: the stream had already started, so it is not retried.
    expect(captured).toHaveLength(1);
  });
});
