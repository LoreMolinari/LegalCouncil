import http from 'node:http';
import https from 'node:https';
import { ChatCompletionError } from './chat-stream.js';

type RequestOptions = {
  url: string;
  body: string;
  apiKey?: string;
  timeoutMs: number;
  signal?: AbortSignal;
};

type HttpResult = {
  status: number;
  body: string;
  reportedCost?: number;
};

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_RESPONSE_HEADER_BYTES = 16 * 1024;

/** Whether a run can send this key: the bearer token characters of RFC 6750. */
export function isStrictBearerKey(key: string): boolean {
  return /^[A-Za-z0-9\-._~+/]+={0,}$/.test(key);
}

function transportFailure(message: string, cost: number | undefined): never {
  throw new ChatCompletionError('strict provider', message, undefined, cost);
}

/**
 * The most one reported cost counts for. A larger figure is recorded as this much, never dropped:
 * it still stops the run at its cap, and sums of recorded costs stay finite.
 */
const MAX_REPORTED_COST_USD = 1e9;

function reportedCost(rawHeaders: readonly string[]): number | undefined {
  const values: string[] = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === 'x-litellm-response-cost')
      values.push(rawHeaders[index + 1]!);
  }
  if (values.length !== 1) return undefined;
  const value = values[0]!.trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || (number === 0 && /[1-9]/.test(value.split(/[eE]/)[0]!)))
    return undefined;
  return Math.min(number, MAX_REPORTED_COST_USD);
}

function requestHeaders(options: RequestOptions): http.OutgoingHttpHeaders {
  return {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(options.body),
    ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
  };
}

function requestSettings(options: RequestOptions): http.RequestOptions {
  return {
    method: 'POST',
    agent: false,
    maxHeaderSize: MAX_RESPONSE_HEADER_BYTES,
    headers: requestHeaders(options),
  };
}

function timeoutRequest(
  request: http.ClientRequest,
  timeoutMs: number,
  fail: () => void,
): NodeJS.Timeout {
  return setTimeout(() => {
    fail();
    request.destroy();
  }, timeoutMs);
}

async function sendRequest(options: RequestOptions): Promise<HttpResult> {
  const url = new URL(options.url);
  const implementation = url.protocol === 'https:' ? https : http;
  let result: HttpResult | undefined;
  let failure: Error | undefined;
  let complete = false;
  let observedCost: number | undefined;

  await new Promise<void>((resolve) => {
    const request = implementation.request(url, requestSettings(options), (response) => {
      observedCost = reportedCost(response.rawHeaders);
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          failure = new Error('Strict provider response exceeded size limit');
          request.destroy();
        } else chunks.push(chunk);
      });
      response.on('error', () => {
        failure ??= new Error('Strict provider response failed');
      });
      response.on('end', () => {
        complete = response.complete;
        result = {
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          ...(observedCost === undefined ? {} : { reportedCost: observedCost }),
        };
      });
    });
    request.on('error', () => {
      failure ??= new Error('Strict provider request failed');
    });
    const abort = () => {
      failure ??= new Error('Strict provider request aborted');
      request.destroy();
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    const timeout = timeoutRequest(request, options.timeoutMs, () => {
      failure ??= new Error('Strict provider request timed out');
    });
    request.on('close', () => {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', abort);
      resolve();
    });
    if (options.signal?.aborted) abort();
    else request.end(options.body);
  });

  if (failure || !complete || !result)
    return transportFailure(
      failure?.message ?? 'Strict provider response ended prematurely',
      observedCost,
    );
  return result;
}

/**
 * One Node HTTP request with no redirect or retry machinery. Resolution waits
 * for the request's local socket to close, including after errors and aborts.
 */
export async function strictHttpRequest(options: RequestOptions): Promise<HttpResult> {
  if (options.signal?.aborted)
    return transportFailure('Strict provider request aborted', undefined);
  if (options.apiKey !== undefined && !isStrictBearerKey(options.apiKey))
    return transportFailure('Invalid strict provider credential', undefined);
  if (Buffer.byteLength(options.body, 'utf8') > MAX_REQUEST_BYTES)
    return transportFailure('Strict provider request exceeded size limit', undefined);
  return sendRequest(options);
}
