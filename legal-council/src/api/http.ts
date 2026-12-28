/**
 * Small HTTP helpers for the local API: JSON bodies, error envelopes, routing.
 * Built on node:http so the API adds no runtime dependency.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { serviceErrorFrom, STATUS_FOR_SERVICE_CODE } from '../services/errors.js';

export interface ErrorBody {
  error: {
    code: string;
    message: string;
  };
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Map any thrown value to an HTTP status and a stable error body. */
export function toErrorResponse(err: unknown): { status: number; body: ErrorBody } {
  if (err instanceof HttpError) {
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
  const serviceError = serviceErrorFrom(err);
  if (serviceError) {
    const mapped = STATUS_FOR_SERVICE_CODE[serviceError.code];
    return {
      status: mapped.status,
      body: { error: { code: mapped.code, message: serviceError.message } },
    };
  }
  // Never expose internal details (paths, SQL, stack traces) to the client.
  return {
    status: 500,
    body: {
      error: { code: 'internal_error', message: 'An internal error occurred. See the server log.' },
    },
  };
}

// ─── Responses (single shared implementation) ────────────────────────────────

/** Internal: write headers and end the response. Used by sendJson and sendText. */
function writeRes(
  res: ServerResponse,
  status: number,
  payload: string,
  contentType: string,
  headers: Record<string, string>,
): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(payload);
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  writeRes(res, status, payload, 'application/json; charset=utf-8', headers);
}

export function sendText(
  res: ServerResponse,
  status: number,
  content: string,
  contentType: string,
  headers: Record<string, string> = {},
): void {
  writeRes(res, status, content, `${contentType}; charset=utf-8`, headers);
}

/** Send a binary artifact without text encoding headers (notably, no charset for PDFs). */
export function sendBuffer(
  res: ServerResponse,
  status: number,
  content: Buffer,
  contentType: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': content.byteLength,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(content);
}

// ─── Body reading ────────────────────────────────────────────────────────────

/** Read and parse a JSON object body. Rejects bodies over maxBytes. */
export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const body = await readRawBody(req, maxBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_json', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/** Read a raw body (document bytes) into one buffer. Bodies over maxBytes are refused while streaming. */
export async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'payload_too_large', 'Request body is too large');
    }
    chunks.push(buffer);
  }
  if (total === 0) throw new HttpError(400, 'validation_failed', 'The request body is empty');
  return Buffer.concat(chunks, total);
}

// ─── Field extractors ────────────────────────────────────────────────────────

/** Typed accessors for request bodies. Each throws a 400 with the field name. */
export function stringField(
  body: Record<string, unknown>,
  name: string,
  options: { optional: true },
): string | undefined;
export function stringField(
  body: Record<string, unknown>,
  name: string,
  options?: { optional?: false },
): string;
export function stringField(
  body: Record<string, unknown>,
  name: string,
  options: { optional?: boolean } = {},
): string | undefined {
  const value = body[name];
  if (value === undefined || value === null) {
    if (options.optional) return undefined;
    throw new HttpError(400, 'validation_failed', `${name} is required`);
  }
  if (typeof value !== 'string')
    throw new HttpError(400, 'validation_failed', `${name} must be a string`);
  return value;
}

/** Like `stringField` but for required fields — returns `string` with no `| undefined`. */
export function requiredStringField(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (value === undefined || value === null || typeof value !== 'string') {
    throw new HttpError(400, 'validation_failed', `${name} must be a string`);
  }
  return value;
}

export function booleanField(body: Record<string, unknown>, name: string): boolean | undefined {
  const value = body[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean')
    throw new HttpError(400, 'validation_failed', `${name} must be true or false`);
  return value;
}

export function numberField(body: Record<string, unknown>, name: string): number | undefined {
  const value = body[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new HttpError(400, 'validation_failed', `${name} must be a number`);
  return value;
}

export function objectField(
  body: Record<string, unknown>,
  name: string,
): Record<string, unknown> | undefined {
  const value = body[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'validation_failed', `${name} must be an object`);
  return value as Record<string, unknown>;
}

/** Compile a path such as /cases/:caseId/runs into a matcher. */
export function compilePath(path: string): { pattern: RegExp; names: string[] } {
  const names: string[] = [];
  const source = path
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        names.push(segment.slice(1));
        return '([^/]+)';
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { pattern: new RegExp(`^${source}$`), names };
}

/** A required header, percent-decoded when requested. */
export function headerValue(
  req: IncomingMessage,
  name: string,
  label: string,
  decode = false,
): string {
  const value = req.headers[name];
  if (typeof value !== 'string' || value === '') {
    throw new HttpError(400, 'validation_failed', `${label} header is required`);
  }
  if (!decode) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'validation_failed', `${label} header is not valid percent-encoding`);
  }
}
