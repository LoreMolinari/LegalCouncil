/**
 * Body checks at the server boundary. Every state-changing request is held to its route's size
 * limit, and a non-empty JSON body must parse, before the handler runs, so a route that never
 * reads its body cannot be sent an oversized or malformed one.
 */

import type { IncomingMessage } from 'node:http';
import { HttpError, readJsonBody, readRawBody } from './http.js';

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

interface RequestBody {
  readBody(): Promise<Record<string, unknown>>;
  readRaw(): Promise<Buffer>;
}

interface BodyRoute {
  raw: boolean;
  maxBodyBytes: number;
}

function tooLarge(): HttpError {
  return new HttpError(413, 'payload_too_large', 'Request body is too large');
}

/** Bytes past the limit that are read and discarded so the 413 goes out on a clean connection. */
const DRAIN_BYTES = 8 * 1024 * 1024;

/**
 * Reads the whole body, which may be empty, and refuses it when it passes maxBytes. Leaving the
 * loop early would destroy the socket while the client is still writing, so an oversized body is
 * drained (up to DRAIN_BYTES more) before the refusal; past that the connection is dropped. Bytes
 * of a body that is known to be refused are not kept.
 */
async function readUpTo(req: IncomingMessage, maxBytes: number, declared = 0): Promise<Buffer> {
  let chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > maxBytes + DRAIN_BYTES) throw tooLarge();
    if (total > maxBytes) chunks = [];
    else if (declared <= maxBytes) chunks.push(buffer);
  }
  if (total > maxBytes) throw tooLarge();
  return Buffer.concat(chunks, total);
}

function parseJsonObject(bytes: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_json', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Checks the body of a state-changing request against its route. Raw routes are checked by
 * Content-Length only and still stream their bytes on demand; JSON routes are read and parsed
 * here. An empty body passes, and a route that needs one answers 400 when it asks for it.
 */
export async function checkedBody(
  req: IncomingMessage,
  method: string,
  route: BodyRoute,
  rawLimit: number,
): Promise<RequestBody> {
  const limit = route.raw ? rawLimit : route.maxBodyBytes;
  const lazy: RequestBody = {
    readBody: () => readJsonBody(req, route.maxBodyBytes),
    readRaw: () => readRawBody(req, rawLimit),
  };
  if (!STATE_CHANGING.has(method)) return lazy;
  const declared = Number(req.headers['content-length'] ?? 0);
  // Far past the limit, refuse without reading; the connection is then closed.
  if (declared > limit + DRAIN_BYTES) throw tooLarge();
  if (route.raw) {
    if (declared > limit) await readUpTo(req, limit, declared);
    return lazy;
  }

  const bytes = await readUpTo(req, limit, declared);
  const parsed = bytes.length > 0 ? parseJsonObject(bytes) : undefined;
  const empty = () => new HttpError(400, 'validation_failed', 'The request body is empty');
  return {
    readBody: () => (parsed ? Promise.resolve(parsed) : Promise.reject(empty())),
    readRaw: () => (bytes.length > 0 ? Promise.resolve(bytes) : Promise.reject(empty())),
  };
}
