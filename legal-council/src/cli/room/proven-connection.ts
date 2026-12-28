/**
 * Proven connections for `lc room`. The bearer token only travels over a TCP connection whose
 * peer has answered a /health challenge on that same connection. Checking once and then dialing
 * again is not enough: if `lc serve` dies between two requests, another local user can bind the
 * port and receive the next request, with no error on the client side.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { request } from 'node:http';
import { connect, type Socket } from 'node:net';
import { healthProof, normalizeSocketAddress } from '../../api/auth.js';

/** The server did not answer the health check at all, so no proof was possible. */
class ServerUnreachableError extends Error {
  constructor(baseUrl: string) {
    super(`Cannot reach the server at ${baseUrl}. Is \`lc serve\` running?`);
    this.name = 'ServerUnreachableError';
  }
}

/** The listener answered but could not prove it holds the token. The token was not sent. */
export class ServerUnverifiedError extends Error {
  constructor(baseUrl: string) {
    super(
      `The server at ${baseUrl} did not prove it holds the API token, so the token was not sent. ` +
        'Another program may be using the port. Start `lc serve` and try again.',
    );
    this.name = 'ServerUnverifiedError';
  }
}

/** One request over a proven connection. */
interface ProvenRequest {
  method: string;
  /** Path and query, starting with `/`. */
  path: string;
  headers: Record<string, string>;
  body?: string;
}

interface RawResponse {
  status: number;
  text: string;
}

interface ProvenSocket {
  socket: Socket;
  lastUsed: number;
}

interface Slot {
  conn?: ProvenSocket;
  queue: Promise<unknown>;
}

const HEALTH_TIMEOUT_MS = 5000;
const MAX_HEALTH_BYTES = 64 * 1024;
// A stop request waits behind the request in flight, so a stalled answer must end.
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
// Node's server drops an idle keep-alive socket after 5s; an older socket is replaced rather
// than raced against that close.
const REUSE_IDLE_MS = 2000;

const slots = new Map<string, Slot>();

/** The peer answered, but not with HTTP or not within the size limit. */
class InvalidAnswerError extends Error {}

/** True when the peer sent an answer that is not valid HTTP or is too large. */
function isInvalidAnswer(err: unknown): boolean {
  if (err instanceof InvalidAnswerError) return true;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && code.startsWith('HPE_');
}

/**
 * Send one request on `socket` and read the whole answer. Never follows a redirect. The deadline
 * is wall-clock: an idle timeout restarts with every byte, so a dripping answer would never end.
 */
function exchange(
  socket: Socket,
  host: string,
  req: ProvenRequest,
  limits: { maxBytes: number; timeoutMs: number },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => outgoing.destroy(new Error('timed out')), limits.timeoutMs);
    const fail = (err: unknown) => {
      clearTimeout(timer);
      reject(err);
    };
    // No `agent`: with `agent: false` Node ignores createConnection and dials a fresh socket.
    const outgoing = request(
      {
        createConnection: () => socket,
        setHost: false,
        method: req.method,
        path: req.path,
        headers: { ...req.headers, host, connection: 'keep-alive' },
      },
      (res) => {
        if (res.socket !== socket) {
          outgoing.destroy(new Error('answer arrived on another connection'));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > limits.maxBytes) {
            outgoing.destroy(new InvalidAnswerError('answer too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', fail);
      },
    );
    outgoing.on('error', fail);
    outgoing.end(req.body);
  });
}

/** True when the /health answer proves the token for the peer this socket is connected to. */
function provesToken(answer: RawResponse, socket: Socket, token: string, challenge: string) {
  if (answer.status !== 200) return false;
  let body: unknown;
  try {
    body = JSON.parse(answer.text);
  } catch {
    return false;
  }
  if (!body || typeof body !== 'object') return false;
  const { proof, address, port } = body as Record<string, unknown>;
  if (typeof address !== 'string' || typeof port !== 'number') return false;
  const peer = normalizeSocketAddress(socket.remoteAddress ?? '');
  if (address !== peer || port !== socket.remotePort) return false;
  if (typeof proof !== 'string' || !/^[0-9a-fA-F]{64}$/.test(proof)) return false;
  const expected = Buffer.from(healthProof(token, challenge, address, port), 'hex');
  return timingSafeEqual(Buffer.from(proof, 'hex'), expected);
}

function dial(hostname: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: hostname, port });
    socket.setTimeout(HEALTH_TIMEOUT_MS, () => socket.destroy(new Error('connect timed out')));
    socket.once('connect', () => {
      socket.setTimeout(0);
      socket.off('error', reject);
      resolve(socket);
    });
    socket.once('error', reject);
  });
}

/** Open a socket and have its peer prove the token on it. */
async function openProven(baseUrl: string, token: string): Promise<ProvenSocket> {
  const url = new URL(baseUrl);
  let socket: Socket;
  let answer: RawResponse;
  const challenge = randomBytes(32).toString('hex');
  try {
    socket = await dial(url.hostname.replace(/^\[(.*)\]$/, '$1'), Number(url.port || 80));
  } catch {
    throw new ServerUnreachableError(baseUrl);
  }
  try {
    answer = await exchange(
      socket,
      url.host,
      { method: 'GET', path: `/api/v1/health?challenge=${challenge}`, headers: {} },
      { maxBytes: MAX_HEALTH_BYTES, timeoutMs: HEALTH_TIMEOUT_MS },
    );
  } catch (err) {
    socket.destroy();
    // A timeout or reset is a busy or restarting server; following goes on. Only an answer that is
    // not HTTP or is too large counts against the listener.
    if (isInvalidAnswer(err)) throw new ServerUnverifiedError(baseUrl);
    throw new ServerUnreachableError(baseUrl);
  }
  if (socket.destroyed || !provesToken(answer, socket, token, challenge)) {
    socket.destroy();
    throw new ServerUnverifiedError(baseUrl);
  }
  // A freed keep-alive socket must not hold the process open between polls.
  socket.unref();
  return { socket, lastUsed: Date.now() };
}

function slotFor(baseUrl: string, token: string): Slot {
  const key = `${baseUrl}\n${token}`;
  let slot = slots.get(key);
  if (!slot) {
    slot = { queue: Promise.resolve() };
    slots.set(key, slot);
  }
  return slot;
}

/** Reuse the slot's proven socket while it is open and recently used, else prove a new one. */
async function provenSocket(slot: Slot, baseUrl: string, token: string): Promise<ProvenSocket> {
  const current = slot.conn;
  if (current && !current.socket.destroyed && Date.now() - current.lastUsed < REUSE_IDLE_MS) {
    return current;
  }
  slot.conn = undefined;
  current?.socket.destroy();
  return adopt(slot, await openProven(baseUrl, token));
}

/** Make `conn` the slot's connection, dropping it again when it closes. */
function adopt(slot: Slot, conn: ProvenSocket): ProvenSocket {
  const previous = slot.conn;
  slot.conn = conn;
  previous?.socket.destroy();
  conn.socket.once('close', () => {
    if (slot.conn === conn) slot.conn = undefined;
  });
  // An idle socket can be reset by the server. Without a listener that error ends the process;
  // the socket then closes and the next request proves a new one.
  conn.socket.on('error', () => {
    if (slot.conn === conn) slot.conn = undefined;
  });
  return conn;
}

/**
 * Prove the server at `baseUrl` holds `token` on a fresh connection and keep that connection for
 * the next request. Returns the address and port the proof named.
 */
export async function proveServer(
  baseUrl: string,
  token: string,
): Promise<{ address: string; port: number }> {
  const conn = await openProven(baseUrl, token);
  const address = normalizeSocketAddress(conn.socket.remoteAddress ?? '');
  const port = conn.socket.remotePort ?? 0;
  const host = address.includes(':') ? `[${address}]` : address;
  const slot = slotFor(`http://${host}:${port}`, token);
  // Never replace a connection a queued request may be using.
  if (slot.conn && !slot.conn.socket.destroyed) conn.socket.destroy();
  else adopt(slot, conn);
  return { address, port };
}

/**
 * Send a request that carries the token, over a connection whose peer proved the token first.
 * Requests to one server go one at a time, since a socket carries one exchange at a time.
 */
export function sendProven(
  baseUrl: string,
  token: string,
  req: ProvenRequest,
): Promise<RawResponse> {
  const slot = slotFor(baseUrl, token);
  const run = async (): Promise<RawResponse> => {
    const conn = await provenSocket(slot, baseUrl, token);
    conn.socket.ref();
    try {
      return await exchange(conn.socket, new URL(baseUrl).host, req, {
        maxBytes: MAX_RESPONSE_BYTES,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
    } catch (err) {
      conn.socket.destroy();
      throw err;
    } finally {
      conn.lastUsed = Date.now();
      conn.socket.unref();
    }
  };
  const result = slot.queue.then(run, run);
  slot.queue = result.catch(() => undefined);
  return result;
}
