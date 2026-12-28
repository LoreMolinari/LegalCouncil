/**
 * Limits of the proven connection `lc room` uses: a deadline and a byte cap per answer, a reset
 * on an idle socket, and which health answers count against the listener.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createServer as createTcpServer, Socket, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { healthProof } from '../../src/api/auth.js';
import {
  proveServer,
  sendProven,
  ServerUnverifiedError,
} from '../../src/cli/room/proven-connection.js';

const TOKEN = 'e'.repeat(64);
const servers: Server[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

type Handler = (req: IncomingMessage, res: ServerResponse, port: number) => void;

/** An HTTP server that proves the token on /health unless `handler` answers first. */
async function fakeServer(handler: Handler, health?: Handler) {
  const sockets: Socket[] = [];
  const paths: string[] = [];
  const server = createHttpServer((req, res) => {
    const port = (server.address() as AddressInfo).port;
    const url = new URL(req.url ?? '/', 'http://localhost');
    paths.push(url.pathname);
    if (url.pathname === '/api/v1/health') {
      if (health) return health(req, res, port);
      const proof = healthProof(TOKEN, url.searchParams.get('challenge') ?? '', '127.0.0.1', port);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ address: '127.0.0.1', port, proof }));
    }
    handler(req, res, port);
  });
  server.on('connection', (socket) => sockets.push(socket));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, paths, sockets };
}

const ok = (res: ServerResponse) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end('{}');
};

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((r) => setImmediate(r));
  expect(check()).toBe(true);
}

describe('sendProven', () => {
  it('gives up on a stalled answer so the next request in the queue goes out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = await fakeServer((req, res) => {
      if (req.url === '/stall') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{');
        return;
      }
      ok(res);
    });
    const stalled = sendProven(fake.baseUrl, TOKEN, { method: 'GET', path: '/stall', headers: {} });
    const stalledResult = stalled.then(
      () => 'resolved',
      (err: Error) => err.message,
    );
    const stop = sendProven(fake.baseUrl, TOKEN, { method: 'POST', path: '/stop', headers: {} });
    await until(() => fake.paths.includes('/stall'));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await stalledResult).toMatch(/timed out/);
    vi.useRealTimers();
    expect((await stop).status).toBe(200);
    expect(fake.paths).toContain('/stop');
  }, 20_000);

  it('refuses an answer larger than its byte cap', async () => {
    const big = Buffer.alloc(33 * 1024 * 1024, 'a');
    const fake = await fakeServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(big);
    });
    await expect(
      sendProven(fake.baseUrl, TOKEN, { method: 'GET', path: '/big', headers: {} }),
    ).rejects.toThrow(/too large/);
  }, 20_000);

  it('survives a reset on an idle proven socket and proves a new one', async () => {
    const fake = await fakeServer((_req, res) => ok(res));
    const first = await sendProven(fake.baseUrl, TOKEN, { method: 'GET', path: '/a', headers: {} });
    expect(first.status).toBe(200);
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      for (const socket of fake.sockets) socket.resetAndDestroy();
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    expect(uncaught).toEqual([]);
    const second = await sendProven(fake.baseUrl, TOKEN, {
      method: 'GET',
      path: '/b',
      headers: {},
    });
    expect(second.status).toBe(200);
  });
});

describe('proveServer', () => {
  it('counts the health answer in bytes, not characters', async () => {
    const fake = await fakeServer(
      (_req, res) => ok(res),
      (req, res, port) => {
        const challenge = new URL(req.url ?? '/', 'http://localhost').searchParams.get('challenge');
        const proof = healthProof(TOKEN, challenge ?? '', '127.0.0.1', port);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // 60,000 characters, 180,000 bytes: over the 64 KiB limit.
        res.end(JSON.stringify({ address: '127.0.0.1', port, proof, pad: '€'.repeat(60_000) }));
      },
    );
    await expect(proveServer(fake.baseUrl, TOKEN)).rejects.toBeInstanceOf(ServerUnverifiedError);
  });

  it('reports a listener that answers with something other than HTTP as unverified', async () => {
    const server = createTcpServer((socket) => {
      socket.on('data', () => socket.end('SSH-2.0-not-http\r\n\r\n'));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    await expect(proveServer(`http://127.0.0.1:${port}`, TOKEN)).rejects.toBeInstanceOf(
      ServerUnverifiedError,
    );
  });

  it('ends a health answer that drips one byte at a time at its deadline, as unreachable', async () => {
    const fake = await fakeServer(
      (_req, res) => ok(res),
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const drip = setInterval(() => res.write(' '), 500);
        res.on('close', () => clearInterval(drip));
      },
    );
    const started = Date.now();
    const error = await proveServer(fake.baseUrl, TOKEN).catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ServerUnverifiedError);
    expect((error as Error).message).toMatch(/Cannot reach/);
    expect(Date.now() - started).toBeLessThan(7_000);
  }, 15_000);

  it('reports a reset right after connecting as unreachable, without an uncaught error', async () => {
    const fake = await fakeServer((_req, res) => ok(res));
    const uncaught = vi.fn();
    const emit = Socket.prototype.emit as (this: Socket, ...args: unknown[]) => boolean;
    // Reset the client's socket before the code that awaits the connection can run.
    vi.spyOn(Socket.prototype, 'emit').mockImplementation(function (
      this: Socket,
      event: string,
      ...args: unknown[]
    ) {
      const result = emit.call(this, event, ...args);
      if (event === 'connect') {
        if (this.listenerCount('error') === 0) this.once('error', uncaught);
        this.destroy(new Error('read ECONNRESET'));
      }
      return result;
    });
    await expect(proveServer(fake.baseUrl, TOKEN)).rejects.toThrow(/Cannot reach/);
    expect(uncaught).not.toHaveBeenCalled();
  });

  it('reports a reset during the health check as unreachable, not unverified', async () => {
    const server = createTcpServer((socket) => {
      socket.on('data', () => socket.resetAndDestroy());
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const error = await proveServer(`http://127.0.0.1:${port}`, TOKEN).catch((err: Error) => err);
    expect(error).not.toBeInstanceOf(ServerUnverifiedError);
    expect((error as Error).message).toMatch(/Cannot reach/);
  });
});
