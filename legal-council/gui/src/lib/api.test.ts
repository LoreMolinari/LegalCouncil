import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient, isBudgetRefusal } from './api';

const BASE = 'http://127.0.0.1:7411/api/v1';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeClient(
  options: {
    token?: string | null;
    respond?: (url: string, init: RequestInit) => Response | Promise<Response>;
  } = {},
) {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const respond = options.respond ?? (() => jsonResponse({ cases: [] }));
    return respond(url, init ?? {});
  });
  const client = createApiClient({
    baseUrl: BASE,
    getToken: () => (options.token === undefined ? 'tok-123' : options.token),
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  return { client, fetchImpl };
}

const headersOf = (init: RequestInit) => init.headers as Record<string, string>;

describe('auth header', () => {
  it('sends the bearer token on protected routes', async () => {
    const { client, fetchImpl } = makeClient();
    await client.listCases();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/cases`);
    expect(headersOf(init).Authorization).toBe('Bearer tok-123');
  });

  it('does not send a token to GET /health', async () => {
    const { client, fetchImpl } = makeClient({
      respond: () => jsonResponse({ status: 'ok', api_version: 'v1', schema_version: 1 }),
    });
    await client.health();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/health`);
    expect(headersOf(init).Authorization).toBeUndefined();
  });

  it('does not call the network when no token is set', async () => {
    const { client, fetchImpl } = makeClient({ token: '' });
    await expect(client.listCases()).rejects.toMatchObject({ kind: 'token_missing', status: 401 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('trims whitespace around the token', async () => {
    const { client, fetchImpl } = makeClient({ token: '  tok-9  ' });
    await client.listCases();
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(headersOf(init).Authorization).toBe('Bearer tok-9');
  });
});

describe('writes', () => {
  it('sends JSON content type and an empty object body when there is no payload', async () => {
    const { client, fetchImpl } = makeClient({
      respond: () => new Response(null, { status: 202 }),
    });
    await client.stopRun('run-1');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/runs/run-1/stop`);
    expect(init.method).toBe('POST');
    expect(headersOf(init)['Content-Type']).toBe('application/json');
    expect(init.body).toBe('{}');
  });

  it('sends JSON content type on PUT /settings with the patch as body', async () => {
    const { client, fetchImpl } = makeClient({
      respond: () =>
        jsonResponse({
          config: {},
          providers: [],
        }),
    });
    await client.putSettings({ cost_cap_multiplier: '2' });
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.method).toBe('PUT');
    expect(headersOf(init)['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({ cost_cap_multiplier: '2' });
  });

  it('confirms the launch cost and the destination explicitly', async () => {
    const { client, fetchImpl } = makeClient({
      respond: () => jsonResponse({ run: { id: 'r1' } }, 202),
    });
    await client.launchRun('r1', {
      provider: 'litellm',
      model: 'gpt-x',
      baseUrl: 'http://localhost:4000',
    });
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(init.body))).toEqual({
      confirm_cost: true,
      expected_provider: 'litellm',
      expected_model: 'gpt-x',
      expected_base_url: 'http://localhost:4000',
    });
  });

  it('does not send a content type on GET requests', async () => {
    const { client, fetchImpl } = makeClient();
    await client.listCases();
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(headersOf(init)['Content-Type']).toBeUndefined();
  });
});

describe('error normalisation', () => {
  it('turns the API error envelope into ApiError with status and code', async () => {
    const { client } = makeClient({
      respond: () =>
        jsonResponse(
          {
            error: {
              code: 'validation_failed',
              message: 'n_runs must be an integer between 1 and 10',
            },
          },
          400,
        ),
    });
    const error = await client.listCases().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      kind: 'http',
      status: 400,
      code: 'validation_failed',
      message: 'n_runs must be an integer between 1 and 10',
    });
  });

  it('keeps 401 unauthorized as an http error with status 401', async () => {
    const { client } = makeClient({
      respond: () =>
        jsonResponse({ error: { code: 'unauthorized', message: 'Token missing or wrong' } }, 401),
    });
    await expect(client.getSettings()).rejects.toMatchObject({
      kind: 'http',
      status: 401,
      code: 'unauthorized',
    });
  });

  it('reports a network failure as the unavailable kind', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const client = createApiClient({
      baseUrl: BASE,
      getToken: () => 'tok',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.listCases()).rejects.toMatchObject({
      kind: 'unavailable',
      status: 0,
      code: 'unavailable',
    });
  });

  it('treats a non-JSON 5xx from the dev proxy as unavailable', async () => {
    const { client } = makeClient({
      respond: () => new Response('Error occurred while trying to proxy', { status: 500 }),
    });
    await expect(client.listCases()).rejects.toMatchObject({
      kind: 'unavailable',
      code: 'unavailable',
    });
  });

  it('keeps a JSON 500 from the API as an http error', async () => {
    const { client } = makeClient({
      respond: () =>
        jsonResponse({ error: { code: 'internal_error', message: 'Internal error' } }, 500),
    });
    await expect(client.listCases()).rejects.toMatchObject({
      kind: 'http',
      status: 500,
      code: 'internal_error',
    });
  });

  it('reports a timeout as unavailable', async () => {
    const fetchImpl = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const client = createApiClient({
      baseUrl: BASE,
      getToken: () => 'tok',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 5,
    });
    await expect(client.listCases()).rejects.toMatchObject({ kind: 'unavailable' });
  });
});

describe('budget refusal', () => {
  it('recognises only the budget_exceeded conflict', () => {
    expect(isBudgetRefusal(new ApiError('http', 409, 'budget_exceeded', 'x'))).toBe(true);
    expect(
      isBudgetRefusal(new ApiError('http', 409, 'precondition_failed', 'budget mentioned')),
    ).toBe(false);
    expect(isBudgetRefusal(new ApiError('http', 400, 'budget_exceeded', 'x'))).toBe(false);
    expect(isBudgetRefusal(new Error('budget'))).toBe(false);
  });
});

describe('case and document edits', () => {
  it('sends PATCH with JSON content type when renaming a case', async () => {
    const { client, fetchImpl } = makeClient({
      respond: () => jsonResponse({ case: { id: 'c1', name: 'New' } }),
    });
    await client.updateCase('c1', { name: 'New' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/cases/c1`);
    expect(init.method).toBe('PATCH');
    expect(headersOf(init)['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({ name: 'New' });
  });

  it('sends PATCH with side for a document', async () => {
    const { client, fetchImpl } = makeClient({
      respond: () => jsonResponse({ document: { id: 'd1' } }),
    });
    await client.updateDocument('c1', 'd1', { side: 'convenuto' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/cases/c1/documents/d1`);
    expect(init.method).toBe('PATCH');
    expect(headersOf(init)['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({ side: 'convenuto' });
  });

  it('deletes a case with DELETE and accepts 204', async () => {
    const { client, fetchImpl } = makeClient({
      respond: () => new Response(null, { status: 204 }),
    });
    await expect(client.deleteCase('c1')).resolves.toBeUndefined();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/cases/c1`);
    expect(init.method).toBe('DELETE');
    expect(headersOf(init)['Content-Type']).toBe('application/json');
    expect(init.body).toBe('{}');
  });

  it('surfaces a 409 conflict while a run is active', async () => {
    const { client } = makeClient({
      respond: () => jsonResponse({ error: { code: 'conflict', message: 'run is running' } }, 409),
    });
    await expect(client.deleteCase('c1')).rejects.toMatchObject({ status: 409, code: 'conflict' });
  });
});

describe('endpoint behaviour', () => {
  it('returns null for insights that have not been generated (404 not_found)', async () => {
    const { client } = makeClient({
      respond: () =>
        jsonResponse({ error: { code: 'not_found', message: 'No insights yet' } }, 404),
    });
    await expect(client.getInsights('case-1')).resolves.toBeNull();
  });

  it('rethrows other 404 errors for insights', async () => {
    const { client } = makeClient({
      respond: () => jsonResponse({ error: { code: 'method_not_allowed', message: 'x' } }, 405),
    });
    await expect(client.getInsights('case-1')).rejects.toMatchObject({ status: 405 });
  });

  it('sends the transcript page parameters in the query string', async () => {
    const { client, fetchImpl } = makeClient({
      respond: () => jsonResponse({ entries: [], total: 0, limit: 20, offset: 40 }),
    });
    await client.getTranscript('run-1', { limit: 20, offset: 40 });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/runs/run-1/transcript?limit=20&offset=40`);
  });

  it('polls the transcript by write-order cursor', async () => {
    const { client, fetchImpl } = makeClient({
      respond: () => jsonResponse({ entries: [], total: 0, limit: 50, next_after: 7 }),
    });
    const page = await client.getTranscriptSince('run-1', 7, 50);
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/runs/run-1/transcript?after=7&limit=50`);
    expect(page.next_after).toBe(7);
  });

  it('returns export text and the content type without parsing JSON', async () => {
    const { client, fetchImpl } = makeClient({
      respond: () =>
        new Response('# Report', { status: 200, headers: { 'Content-Type': 'text/markdown' } }),
    });
    const result = await client.exportRun('run-1', 'md');
    expect(result).toEqual({ text: '# Report', contentType: 'text/markdown' });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/runs/run-1/export?format=md`);
  });

  it('returns the run PDF as a Blob and requests application/pdf', async () => {
    const { client, fetchImpl } = makeClient({
      respond: () =>
        new Response('%PDF-1.7', { status: 200, headers: { 'Content-Type': 'application/pdf' } }),
    });
    const blob = await client.exportRunPdf('run-1', 'en');
    expect(blob.type).toBe('application/pdf');
    expect(await blob.text()).toBe('%PDF-1.7');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/runs/run-1/export?format=pdf&language=en`);
    expect(new Headers(init.headers).get('Accept')).toBe('application/pdf');
  });

  it('compares two runs with left and right query parameters', async () => {
    const { client, fetchImpl } = makeClient({
      respond: () => jsonResponse({ left: {}, right: {} }),
    });
    await client.compareRuns('a', 'b');
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/runs/compare?left=a&right=b`);
  });

  it('accepts 204 responses without a body', async () => {
    const { client } = makeClient({ respond: () => new Response(null, { status: 204 }) });
    await expect(client.deleteDocument('case-1', 'doc-1')).resolves.toBeUndefined();
  });
});
