/**
 * ChatCompletionClient reads at most a bounded number of bytes from a response, so a broken or
 * hostile endpoint cannot make the process hold an arbitrarily large body in memory.
 */

import { describe, it, expect } from 'vitest';
import { ChatCompletionClient } from '../../src/engine/chat-completion.js';

const base = { label: 'litellm', baseUrl: 'http://localhost:4000', model: 'team-gpt' };
const MiB = 1024 * 1024;

/** A response whose body is `total` bytes of `text` repeated, counting how many were pulled. */
function countedResponse(
  prefix: string,
  fill: string,
  suffix: string,
  total: number,
  init: ResponseInit,
): { response: Response; pulled: () => number } {
  const encoder = new TextEncoder();
  const chunk = encoder.encode(fill.repeat(Math.ceil((64 * 1024) / fill.length)));
  let sent = 0;
  let stage = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (stage === 0) {
        const head = encoder.encode(prefix);
        sent += head.length;
        stage = 1;
        controller.enqueue(head);
        return;
      }
      if (sent < total) {
        sent += chunk.length;
        controller.enqueue(chunk);
        return;
      }
      if (stage === 1) {
        stage = 2;
        controller.enqueue(encoder.encode(suffix));
        return;
      }
      controller.close();
    },
  });
  return { response: new Response(body, init), pulled: () => sent };
}

function clientFor(response: Response, stream = false): ChatCompletionClient {
  return new ChatCompletionClient({
    ...base,
    stream,
    maxRetries: 0,
    fetchImpl: async () => response,
  });
}

describe('ChatCompletionClient body bounds', () => {
  it('refuses a JSON completion larger than 16 MiB', async () => {
    const { response } = countedResponse(
      '{"choices":[{"message":{"content":"',
      'a',
      '"}}]}',
      17 * MiB,
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
    await expect(clientFor(response).complete('s', 'u')).rejects.toThrow(/larger than 16 MiB/);
  });

  it('refuses a streamed completion larger than 16 MiB', async () => {
    const line = 'data: {"choices":[{"delta":{"content":"aaaaaaaaaaaaaaaa"}}]}\n\n';
    const { response } = countedResponse('', line, 'data: [DONE]\n\n', 17 * MiB, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
    await expect(clientFor(response, true).complete('s', 'u')).rejects.toThrow(
      /larger than 16 MiB/,
    );
  });

  it('reads at most 64 KiB of an error body', async () => {
    const { response, pulled } = countedResponse('', 'e', '', 4 * MiB, { status: 400 });
    await expect(clientFor(response).complete('s', 'u')).rejects.toThrow(/HTTP 400: eee/);
    // The stream may pull a few chunks ahead; far less than the 4 MiB body.
    expect(pulled()).toBeLessThan(MiB);
  });
});

describe('ChatCompletionClient error excerpts', () => {
  it('redacts a key before cutting the excerpt, so no key prefix survives', async () => {
    const body = `${'.'.repeat(295)}sk-ant-ABCDEFGH12345678 tail`;
    const response = new Response(body, { status: 400 });
    let message = '';
    try {
      await clientFor(response).complete('s', 'u');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('HTTP 400');
    expect(message).not.toContain('sk-an');
  });
});
