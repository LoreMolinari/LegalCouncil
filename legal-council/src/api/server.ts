/**
 * Local HTTP server for the Legal Council API.
 *
 * Guards, in order, for every request:
 *   1. Host header must name the bound loopback address (blocks DNS rebinding).
 *   2. An Origin header, when present, must be on the allowlist (blocks other sites).
 *   3. Route must exist (404) and accept the method (405).
 *   4. Bearer token must match, except on /health (401).
 *   5. Requests that change state must send application/json (415). A cross-site
 *      form cannot send that content type without a CORS preflight, which is refused.
 *   6. Their body must fit the route's limit (413) and, unless empty, parse as a JSON
 *      object (400), whether or not the route reads it (request-body.ts).
 */

import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  createRouteTable,
  matchRoute,
  allowedMethodsFor,
  MAX_RAW_BODY_BYTES,
  type RouteContext,
  type RouteTable,
} from './routes.js';
import { sendJson, sendText, sendBuffer, toErrorResponse, type ErrorBody } from './http.js';
import { tokenMatches } from './auth.js';
import { stopAllLaunches } from '../services/run-launch.js';
import { LaunchRegistry } from '../services/launch-registry.js';
import { redactForStorage } from '../core/redact.js';
import { newGuiKey, serveGui } from './gui.js';
import { checkedBody } from './request-body.js';

/**
 * Local development origins. `lc serve --dev` opts in; the bundled GUI uses its own origin.
 */
export const DEV_ALLOWED_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

interface ApiServerOptions {
  db: Database.Database;
  token: string;
  /** Browser origins allowed besides the served one. None when omitted. */
  allowedOrigins?: string[];
  logger?: (message: string) => void;
  /** In-process launch tracker. Created by the server when omitted. */
  launchRegistry?: LaunchRegistry;
  /** Route table to serve. Defaults to the production table (createRouteTable()). */
  routes?: RouteTable;
  guiDir?: string;
  /** The key in the GUI link (see serveToken in gui.ts). A new random one when omitted. */
  guiKey?: string;
}

interface ListeningAddress {
  host: string;
  port: number;
  url: string;
}

export interface ApiServer {
  listen(port: number, host?: string): Promise<ListeningAddress>;
  /** Stops active runs at their next turn boundary, then closes the server. */
  close(): Promise<void>;
}

/**
 * Addresses `listen` accepts. Narrower than the outbound loopback check (types/loopback-host.ts):
 * the Host allowlist below names exactly these three, so 127.0.0.2 is refused here.
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

/**
 * Refuses an allowed origin that a browser could never send: it must be an http(s) URL written
 * exactly as its serialized origin (lowercase scheme and host, no default port, path, query,
 * fragment or credentials), e.g. `http://localhost:3000`.
 */
export function validatedOrigins(origins: readonly string[]): Set<string> {
  for (const origin of origins) {
    let url: URL | undefined;
    try {
      url = new URL(origin);
    } catch {
      /* reported below */
    }
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.origin !== origin) {
      throw new Error(
        `Invalid allowed origin (--allow-origin): "${origin}". Use scheme://host[:port], e.g. http://localhost:3000`,
      );
    }
  }
  return new Set(origins);
}

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** The host and origin checks every request passes first. Returns the refusal, if any. */
function refusalFor(
  host: string,
  origin: string | undefined,
  hosts: ReadonlySet<string>,
  origins: ReadonlySet<string>,
): { code: string; message: string } | undefined {
  if (!hosts.has(host)) {
    return {
      code: 'forbidden_host',
      message: 'Requests must use the loopback address of this server',
    };
  }
  if (origin !== undefined && origin !== `http://${host}` && !origins.has(origin)) {
    return { code: 'forbidden_origin', message: 'This origin is not allowed to use the local API' };
  }
  return undefined;
}

/**
 * Headers for an error answer. An answer sent before the request body was fully read leaves bytes
 * on the socket, so it closes the connection rather than let a client reuse it and fail.
 */
function errorHeaders(res: ServerResponse, cors: Record<string, string>): Record<string, string> {
  return res.req && !res.req.complete ? { ...cors, Connection: 'close' } : cors;
}

export function createApiServer(options: ApiServerOptions): ApiServer {
  const registry = options.launchRegistry ?? new LaunchRegistry();
  const log = redactingLogger(options.logger ?? ((message: string) => console.error(message)));
  const allowedOrigins = validatedOrigins(options.allowedOrigins ?? []);
  const routes = options.routes ?? createRouteTable();
  const guiAccess = { token: newGuiKey(), guiKey: options.guiKey ?? newGuiKey() };
  const tokens = options.guiDir ? [options.token, guiAccess.token] : [options.token];
  let allowedHosts = new Set<string>();
  let server: Server | undefined;
  let closing: Promise<void> | undefined;
  const handlers = new Set<Promise<void>>();

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const host = (req.headers.host ?? '').toLowerCase();

    const origin = req.headers.origin;
    const refusal = refusalFor(host, origin, allowedHosts, allowedOrigins);
    if (refusal) return sendJson(res, 403, errorBody(refusal.code, refusal.message));
    if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) {
      return sendJson(res, 400, errorBody('validation_failed', 'Invalid request target'));
    }
    const url = new URL(req.url, 'http://localhost');
    const cors = origin ? corsHeaders(origin) : {};

    if (options.guiDir && url.pathname !== '/api' && !url.pathname.startsWith('/api/')) {
      return serveGui(req, res, url.pathname, options.guiDir, guiAccess);
    }

    if (method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    const { matched, methodMismatch } = matchRoute(routes, method, url.pathname);
    if (!matched) {
      if (methodMismatch) {
        const allow = allowedMethodsFor(routes, url.pathname).join(', ');
        return sendJson(
          res,
          405,
          errorBody('method_not_allowed', 'Method not allowed for this route'),
          { ...cors, Allow: allow },
        );
      }
      return sendJson(res, 404, errorBody('not_found', 'No such route'), cors);
    }

    if (
      matched.route.auth &&
      !tokens.some((token) => tokenMatches(bearerToken(req) ?? '', token))
    ) {
      return sendJson(res, 401, errorBody('unauthorized', 'A valid bearer token is required'), {
        ...cors,
        'WWW-Authenticate': 'Bearer',
      });
    }

    const rawRoute = matched.route.raw;
    const contentOk = rawRoute ? isOctetStream(req) : isJson(req);
    if (STATE_CHANGING.has(method) && !contentOk) {
      const message = rawRoute
        ? 'Send the document bytes as application/octet-stream'
        : 'Send requests that change state as application/json';
      return sendJson(res, 415, errorBody('unsupported_media_type', message), cors);
    }

    const ctx: RouteContext = {
      db: options.db,
      registry,
      params: matched.params,
      query: url.searchParams,
      token: options.token,
      req,
      log,
      ...(await checkedBody(req, method, matched.route, MAX_RAW_BODY_BYTES)),
    };

    const reply = await matched.route.handler(ctx);
    if ('binary' in reply) {
      return sendBuffer(res, reply.status, reply.binary, reply.contentType, {
        ...cors,
        'Content-Disposition': `attachment; filename="${reply.filename}"`,
      });
    }
    if ('text' in reply) {
      return sendText(res, reply.status, reply.text, reply.contentType, cors);
    }
    if (reply.status === 204) {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    return sendJson(res, reply.status, reply.body, cors);
  }

  function respondWithError(
    res: ServerResponse,
    err: unknown,
    cors: Record<string, string> = {},
  ): void {
    const { status, body } = toErrorResponse(err);
    if (status === 500)
      log(`API internal error: ${err instanceof Error ? err.message : String(err)}`);
    if (res.headersSent) {
      res.end();
      return;
    }
    sendJson(res, status, body, errorHeaders(res, cors));
  }

  return {
    listen(port: number, host = '127.0.0.1'): Promise<ListeningAddress> {
      if (closing) return Promise.reject(new Error('The local API is shutting down'));
      if (!isLoopbackHost(host)) {
        return Promise.reject(new Error('The local API only listens on a loopback address'));
      }
      server = createServer((req, res) => {
        const origin = req.headers.origin;
        const host = (req.headers.host ?? '').toLowerCase();
        const cors =
          origin && (allowedOrigins.has(origin) || origin === `http://${host}`)
            ? corsHeaders(origin)
            : {};
        const startTime = process.hrtime.bigint();
        // Log the request once the response is fully flushed.
        res.on('finish', () => logRequest(req, res, routes, startTime));

        const handler = handle(req, res).catch((err: unknown) => respondWithError(res, err, cors));
        handlers.add(handler);
        void handler.finally(() => handlers.delete(handler));
      });
      return new Promise((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(port, host, () => {
          const address = server!.address();
          if (!address || typeof address === 'string') {
            reject(new Error('The API server did not report a port'));
            return;
          }
          allowedHosts = new Set([
            `127.0.0.1:${address.port}`,
            `localhost:${address.port}`,
            `[::1]:${address.port}`,
          ]);
          resolve({
            host,
            port: address.port,
            // The bound address, not the name: `localhost` covers two loopback families and only
            // one is bound here, so another local user could answer on the other.
            url: `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`,
          });
        });
      });
    },
    close(): Promise<void> {
      if (closing) return closing;
      const running = server;
      server = undefined;
      closing = (async () => {
        if (running) {
          await new Promise<void>((resolve, reject) => {
            running.close((err) => (err ? reject(err) : resolve()));
            running.closeAllConnections();
          });
        }
        await Promise.all([...handlers]);
        await stopAllLaunches(registry);
      })().finally(() => {
        closing = undefined;
      });
      return closing;
    },
  };
}

/** Routes and services log raw error text; redacting at the sink covers every caller. */
function redactingLogger(sink: (message: string) => void): (message: string) => void {
  return (message) => sink(redactForStorage(message));
}

/** Decoded first, so a percent-encoded home path or key is redacted too. */
function loggedPath(pathname: string): string {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    /* logged as sent */
  }
  return redactForStorage(decoded);
}

function logRequest(
  req: IncomingMessage,
  res: ServerResponse,
  routes: RouteTable,
  startTime: bigint,
): void {
  const pathname = (req.url ?? '/').split('?')[0];
  try {
    const elapsedMs = Number(process.hrtime.bigint() - startTime) / 1_000_000;
    const match = matchRoute(routes, req.method ?? 'GET', pathname);
    const entry: Record<string, unknown> = {
      reqId: randomUUID(),
      method: req.method ?? 'GET',
      route: match.matched ? match.matched.route.path : loggedPath(pathname),
      status: res.statusCode ?? 500,
      duration: Math.round(elapsedMs),
    };
    if (match.matched && match.matched.params) {
      const caseId = extractIdFromParams(match.matched.params, 'caseId');
      const runId = extractIdFromParams(match.matched.params, 'runId');
      if (caseId) entry.caseId = redactForStorage(caseId);
      if (runId) entry.runId = redactForStorage(runId);
    }
    writeLogEntry(entry);
  } catch {
    // matchRoute may throw for unmatched paths; log best-effort.
    writeLogEntry({
      reqId: randomUUID(),
      method: req.method ?? 'GET',
      route: loggedPath(pathname),
      status: res.statusCode ?? 500,
      duration: Math.round(Number(process.hrtime.bigint() - startTime) / 1_000_000),
    });
  }
}

/** JSON escapes C0 controls only; some terminals also act on DEL and the C1 range. */
function writeLogEntry(entry: Record<string, unknown>): void {
  const line = JSON.stringify(entry).replace(
    /[\x7f-\x9f]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  process.stderr.write(`${line}\n`);
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE',
    'Access-Control-Allow-Headers':
      'Authorization, Content-Type, X-Document-Filename, X-Document-Side, X-Document-Classification',
    'Access-Control-Expose-Headers': 'Content-Disposition',
    Vary: 'Origin',
  };
}

function errorBody(code: string, message: string): ErrorBody {
  return { error: { code, message } };
}

function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return undefined;
  return header.slice('Bearer '.length).trim();
}

function isJson(req: IncomingMessage): boolean {
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  return type === 'application/json';
}

function isOctetStream(req: IncomingMessage): boolean {
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  return type === 'application/octet-stream';
}

/** Extract caseId or runId from matched params by looking for expected key or value prefix. */
function extractIdFromParams(
  params: Record<string, string>,
  paramName: 'caseId' | 'runId',
): string | undefined {
  if (paramName in params) return params[paramName];
  for (const [, value] of Object.entries(params)) {
    if (typeof value === 'string' && value.startsWith(paramName === 'caseId' ? 'case-' : 'run-')) {
      return value;
    }
  }
  return undefined;
}
