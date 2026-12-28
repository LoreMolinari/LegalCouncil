import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { strictHttpRequest } from '../../src/engine/strict-http-request.js';

const servers: net.Server[] = [];

async function endpoint(
  reply: string,
): Promise<{ url: string; closed: Promise<void>; requests: () => number }> {
  let count = 0;
  let onClose: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    onClose = resolve;
  });
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      count++;
      socket.write(reply);
    });
    socket.once('close', onClose);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No listening address');
  return {
    url: `http://127.0.0.1:${address.port}/v1/chat/completions`,
    closed,
    requests: () => count,
  };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

describe('strict HTTP response headers', () => {
  it.each(['key ', ' key', 'key\t', 'key\r\ninjected: yes', 'clé', ''])(
    'rejects malformed bearer credential %j before opening a connection',
    async (apiKey) => {
      const target = await endpoint('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
      await expect(
        strictHttpRequest({ url: target.url, body: '{}', apiKey, timeoutMs: 1000 }),
      ).rejects.toMatchObject({
        name: 'ChatCompletionError',
        message: 'Invalid strict provider credential',
        costUsd: undefined,
      });
      expect(target.requests()).toBe(0);
    },
  );

  it('accepts bearer token characters and padding', async () => {
    const target = await endpoint(
      'HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
    );
    await expect(
      strictHttpRequest({
        url: target.url,
        body: '{}',
        apiKey: 'abc-._~+/09==',
        timeoutMs: 1000,
      }),
    ).resolves.toEqual({ status: 200, body: '' });
    await target.closed;
    expect(target.requests()).toBe(1);
  });

  it('rejects oversized headers without retrying or treating a partial cost as known', async () => {
    const target = await endpoint(
      `HTTP/1.1 200 OK\r\nx-litellm-response-cost: 0.25\r\nx-padding: ${'a'.repeat(20_000)}\r\nContent-Length: 2\r\n\r\nok`,
    );
    await expect(
      strictHttpRequest({ url: target.url, body: '{}', timeoutMs: 1000 }),
    ).rejects.toMatchObject({
      name: 'ChatCompletionError',
      message: 'Strict provider request failed',
      costUsd: undefined,
    });
    await target.closed;
    expect(target.requests()).toBe(1);
  });

  it('accepts headers below the limit and preserves reported cost', async () => {
    const target = await endpoint(
      `HTTP/1.1 200 OK\r\nx-litellm-response-cost: 0.25\r\nx-padding: ${'a'.repeat(8000)}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`,
    );
    await expect(
      strictHttpRequest({ url: target.url, body: '{}', timeoutMs: 1000 }),
    ).resolves.toEqual({ status: 200, body: 'ok', reportedCost: 0.25 });
    await target.closed;
    expect(target.requests()).toBe(1);
  });

  it.each([
    ['1.79e308', 1e9],
    ['1e309', 1e9],
    ['5000000000', 1e9],
    ['1e9', 1e9],
    ['999999999.5', 999999999.5],
  ])('keeps a huge reported cost %s finite and at most 1e9', async (header, expected) => {
    const target = await endpoint(
      `HTTP/1.1 200 OK\r\nx-litellm-response-cost: ${header}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`,
    );
    const response = await strictHttpRequest({ url: target.url, body: '{}', timeoutMs: 1000 });
    expect(response).toEqual({ status: 200, body: 'ok', reportedCost: expected });
    // Two such calls must still add up to a finite spend.
    expect(Number.isFinite(response.reportedCost! + response.reportedCost!)).toBe(true);
    await target.closed;
  });

  it('rejects an already-aborted request without opening a connection', async () => {
    const target = await endpoint('');
    const controller = new AbortController();
    controller.abort();
    await expect(
      strictHttpRequest({
        url: target.url,
        body: '{}',
        timeoutMs: 1000,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ message: 'Strict provider request aborted' });
    expect(target.requests()).toBe(0);
  });

  it('closes an in-flight request on abort without retrying', async () => {
    const target = await endpoint('');
    const controller = new AbortController();
    const result = strictHttpRequest({
      url: target.url,
      body: '{}',
      timeoutMs: 10000,
      signal: controller.signal,
    });
    const failure = expect(result).rejects.toMatchObject({
      message: 'Strict provider request aborted',
      costUsd: undefined,
    });
    const deadline = Date.now() + 5000;
    while (target.requests() === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(target.requests()).toBe(1);
    controller.abort();
    await failure;
    await target.closed;
    expect(target.requests()).toBe(1);
  });
});
