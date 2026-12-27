import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { ChatCompletionClient, ChatCompletionError } from '../../src/engine/chat-completion.js';
import { OpenAICompatibleAgentProvider } from '../../src/engine/turn-resolution.js';

/** Exercise the actual HTTP client against loopback, never a paid provider or the user database. */
async function withServer(
  reply: (res: ServerResponse, attempt: number) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  let attempt = 0;
  const server = createServer((_req, res) => reply(res, ++attempt));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback address');
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

const options = { label: 'test', model: 'test', singleAttempt: true };

describe('known failed-call costs over HTTP', () => {
  it('passes a billed failed response through the agent provider without retrying', async () => {
    let requests = 0;
    await withServer(
      (res) => {
        requests++;
        res.writeHead(503, { 'x-litellm-response-cost': '0.125' });
        res.end('busy');
      },
      async (baseUrl) => {
        const provider = new OpenAICompatibleAgentProvider({ ...options, baseUrl, maxRetries: 3 });
        const error: unknown = await provider
          .callAgent({ role: 'judge', tier: 1, prompt: 'x' })
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ChatCompletionError);
        expect(error).toMatchObject({ status: 503, costUsd: 0.125 });
        expect(requests).toBe(1);
      },
    );
  });

  it('retains all known failed-attempt costs on final HTTP and network errors', async () => {
    await withServer(
      (res, attempt) => {
        if (attempt === 3) {
          res.destroy();
          return;
        }
        res.writeHead(503, { 'x-litellm-response-cost': attempt === 1 ? '0.125' : '0.25' });
        res.end('busy');
      },
      async (baseUrl) => {
        const error: unknown = await new ChatCompletionClient({
          ...options,
          singleAttempt: false,
          baseUrl,
          maxRetries: 2,
          baseDelayMs: 0,
        })
          .complete('s', 'u')
          .catch((e: unknown) => e);
        expect(error).toMatchObject({
          costUsd: 0.375,
          message: expect.stringContaining('request failed'),
        });
      },
    );
    await withServer(
      (res) => {
        res.writeHead(429, { 'x-litellm-response-cost': '0.125' });
        res.end('busy');
      },
      async (baseUrl) => {
        const error: unknown = await new ChatCompletionClient({
          ...options,
          singleAttempt: false,
          baseUrl,
          maxRetries: 1,
          baseDelayMs: 0,
        })
          .complete('s', 'u')
          .catch((e: unknown) => e);
        expect(error).toMatchObject({ status: 429, costUsd: 0.25 });
      },
    );
  });

  it.each([
    { header: undefined, expected: undefined },
    { header: '', expected: undefined },
    { header: '-1', expected: undefined },
    { header: 'Infinity', expected: undefined },
    { header: '0', expected: 0 },
  ])(
    'distinguishes invalid/missing cost from reported zero: $header',
    async ({ header, expected }) => {
      await withServer(
        (res) => {
          res.writeHead(400, header === undefined ? {} : { 'x-litellm-response-cost': header });
          res.end();
        },
        async (baseUrl) => {
          const error: unknown = await new ChatCompletionClient({ ...options, baseUrl })
            .complete('s', 'u')
            .catch((e: unknown) => e);
          expect(error).toBeInstanceOf(ChatCompletionError);
          expect((error as ChatCompletionError).costUsd).toBe(expected);
        },
      );
    },
  );

  it.each([false, true])(
    'retains the cost header when a successful HTTP response has an unusable body (stream=%s)',
    async (stream) => {
      await withServer(
        (res) => {
          res.writeHead(200, { 'x-litellm-response-cost': '0.75' });
          res.end(stream ? 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n' : 'not-json');
        },
        async (baseUrl) => {
          const error: unknown = await new ChatCompletionClient({ ...options, baseUrl, stream })
            .complete('s', 'u')
            .catch((e: unknown) => e);
          expect(error).toBeInstanceOf(ChatCompletionError);
          expect(error).toMatchObject({ costUsd: 0.75 });
        },
      );
    },
  );
});
