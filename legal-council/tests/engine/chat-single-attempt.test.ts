import { describe, expect, it, vi } from 'vitest';
import { ChatCompletionClient } from '../../src/engine/chat-completion.js';
import { OpenAICompatibleAgentProvider } from '../../src/engine/turn-resolution.js';

const base = { label: 'test', baseUrl: 'https://example.invalid/v1', model: 'test-model' };
const completion = JSON.stringify({ choices: [{ message: { content: 'simulata' } }] });
const params = { role: 'attore', tier: 1, prompt: 'prompt' };

describe('single-attempt chat transport', () => {
  it.each([429, 500, 502, 503])(
    'does not retry HTTP %i, even with maxRetries set',
    async (status) => {
      const fetchImpl = vi.fn<typeof fetch>(
        async () => new Response('failure', { status, headers: { 'retry-after': '3600' } }),
      );
      const onBackoff = vi.fn();
      const client = new ChatCompletionClient({
        ...base,
        singleAttempt: true,
        maxRetries: 8,
        fetchImpl,
        onBackoff,
      });

      await expect(client.complete('s', 'u')).rejects.toMatchObject({
        status,
        message: `test returned HTTP ${status}: failure`,
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(onBackoff).not.toHaveBeenCalled();
      expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: 'POST', redirect: 'error' });
    },
  );

  it('does not retry a fetch failure, even when the request may have been sent', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError('connection reset');
    });
    const onBackoff = vi.fn();
    await expect(
      new ChatCompletionClient({
        ...base,
        singleAttempt: true,
        maxRetries: 2,
        fetchImpl,
        onBackoff,
      }).complete('s', 'u'),
    ).rejects.toThrow('test request failed: connection reset');
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(onBackoff).not.toHaveBeenCalled();
  });

  it.each([301, 302, 303, 307, 308])(
    'rejects redirect %i instead of following it',
    async (status) => {
      let redirectedRequests = 0;
      // Simulate fetch's redirect handling without a network request.
      const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
        if (init?.redirect === 'error') throw new TypeError(`redirect ${status}`);
        redirectedRequests++;
        return new Response(completion);
      });
      const onBackoff = vi.fn();
      await expect(
        new ChatCompletionClient({
          ...base,
          singleAttempt: true,
          maxRetries: 3,
          fetchImpl,
          onBackoff,
        }).complete('s', 'u'),
      ).rejects.toThrow(`redirect ${status}`);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(fetchImpl.mock.calls[0][1]?.redirect).toBe('error');
      expect(redirectedRequests).toBe(0);
      expect(onBackoff).not.toHaveBeenCalled();
    },
  );

  it('does not retry an error while building the request', async () => {
    const extraBody: Record<string, unknown> = {};
    extraBody.cycle = extraBody;
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(completion));
    const onBackoff = vi.fn();
    await expect(
      new ChatCompletionClient({
        ...base,
        singleAttempt: true,
        maxRetries: 3,
        extraBody,
        fetchImpl,
        onBackoff,
      }).complete('s', 'u'),
    ).rejects.toThrow('test request failed:');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onBackoff).not.toHaveBeenCalled();
  });

  it('does not retry a 429 before a stream starts', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('busy', { status: 429 }));
    await expect(
      new ChatCompletionClient({
        ...base,
        singleAttempt: true,
        stream: true,
        maxRetries: 3,
        fetchImpl,
      }).complete('s', 'u'),
    ).rejects.toMatchObject({ status: 429 });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][1]?.redirect).toBe('error');
  });

  it('does not retry when a stream fails after a delta', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      let read = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (read++ === 0) {
              controller.enqueue(
                new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
              );
            } else {
              controller.error(new Error('stream reset'));
            }
          },
        }),
      );
    });
    const onBackoff = vi.fn();
    await expect(
      new ChatCompletionClient({
        ...base,
        singleAttempt: true,
        stream: true,
        maxRetries: 3,
        fetchImpl,
        onBackoff,
      }).complete('s', 'u'),
    ).rejects.toThrow('test stream failed before completion: stream reset');
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(onBackoff).not.toHaveBeenCalled();
  });

  it('makes one request for each successful completion', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(completion));
    const client = new ChatCompletionClient({ ...base, singleAttempt: true, fetchImpl });
    expect((await client.complete('s', 'u')).content).toBe('simulata');
    expect((await client.complete('s2', 'u2')).content).toBe('simulata');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchImpl.mock.calls) expect(init?.redirect).toBe('error');
  });

  it.each([undefined, false])(
    'preserves default retries and redirect behavior with singleAttempt=%s',
    async (singleAttempt) => {
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response('busy', { status: 503 }));
      const onBackoff = vi.fn();
      await expect(
        new ChatCompletionClient({
          ...base,
          singleAttempt,
          baseDelayMs: 0,
          fetchImpl,
          onBackoff,
        }).complete('s', 'u'),
      ).rejects.toMatchObject({ status: 503 });
      expect(fetchImpl).toHaveBeenCalledTimes(4);
      expect(onBackoff).toHaveBeenCalledTimes(3);
      for (const [, init] of fetchImpl.mock.calls) expect(init?.redirect).toBeUndefined();
    },
  );

  it('keeps maxRetries=0 distinct from singleAttempt: redirect behavior is unchanged', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('busy', { status: 503 }));
    await expect(
      new ChatCompletionClient({ ...base, maxRetries: 0, fetchImpl }).complete('s', 'u'),
    ).rejects.toMatchObject({ status: 503 });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][1]?.redirect).toBeUndefined();
  });

  it('passes singleAttempt through the agent provider', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('busy', { status: 429 }));
    const onBackoff = vi.fn();
    const provider = new OpenAICompatibleAgentProvider({
      ...base,
      singleAttempt: true,
      maxRetries: 3,
      fetchImpl,
      onBackoff,
    });
    await expect(provider.callAgent(params)).rejects.toMatchObject({ status: 429 });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][1]?.redirect).toBe('error');
    expect(onBackoff).not.toHaveBeenCalled();
  });
});
