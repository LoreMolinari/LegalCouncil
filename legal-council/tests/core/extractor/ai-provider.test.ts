/**
 * The AI extraction provider: the request it sends and what it does with the reply. The endpoint,
 * model and key are config; the environment is never read (the drafting target is tested in
 * tests/services/run-providers.test.ts). Unit tests stub fetch; parity tests use a loopback server.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExtractionProvider } from '../../../src/services/drafting-provider.js';
import { ExtractionPipeline } from '../../../src/core/extractor/pipeline.js';
import type { AiExtractionContext } from '../../../src/types/extractor.js';

const CONTEXT: AiExtractionContext = {
  procedureType: 'civil',
  userRole: 'attore' as AiExtractionContext['userRole'],
  documents: [
    {
      text: 'Contratto di fornitura.',
      documentId: 'doc-1',
      side: 'attore',
      classification: 'claim',
      label: 'Contratto',
      pageCount: 1,
    },
  ],
  outputLanguage: 'it',
};

let calls: Array<{ url: string; init: RequestInit }>;
let reply: { status?: number; body?: unknown; text?: string };

const TARGET = {
  provider: 'openai' as const,
  baseUrl: 'https://endpoint.example.test/v1',
  model: 'gpt-4o-mini',
  apiKey: 'sk-test',
};

function provider(overrides: Partial<typeof TARGET> = {}): ExtractionProvider {
  return new ExtractionProvider({ ...TARGET, ...overrides });
}

function stubFetch() {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const payload = reply.text ?? JSON.stringify(reply.body ?? {});
    return new Response(payload, { status: reply.status ?? 200 });
  });
}

const lastCall = () => calls[calls.length - 1];
const sentBody = () => JSON.parse(String(lastCall().init.body)) as Record<string, unknown>;
const sentHeaders = () => lastCall().init.headers as Record<string, string>;

beforeEach(() => {
  calls = [];
  reply = { body: { choices: [{ message: { content: '{"parties":[]}' } }] } };
  stubFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ExtractionProvider target', () => {
  it('posts to the endpoint it is given, with the model it is given', async () => {
    await provider().extract(CONTEXT);
    expect(lastCall().url).toBe(`${TARGET.baseUrl}/chat/completions`);
    expect(sentBody().model).toBe(TARGET.model);
  });
});

describe('ExtractionProvider request', () => {
  it('asks for a JSON object without overriding model temperature', async () => {
    await provider().extract(CONTEXT);
    const body = sentBody();
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.max_completion_tokens).toBe(16384);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });

  it('sends the configured key as a bearer token', async () => {
    await provider({ apiKey: 'sk-config' }).extract(CONTEXT);
    expect(sentHeaders().Authorization).toBe('Bearer sk-config');
  });

  it('carries the document text in the user message', async () => {
    await provider().extract(CONTEXT);
    const messages = sentBody().messages as Array<{ role: string; content: string }>;
    expect(messages[1].role).toBe('user');
    expect(messages[1].content).toContain('Contratto di fornitura.');
  });
});

describe('ExtractionProvider reply', () => {
  it('returns the raw model text unchanged', async () => {
    const raw = '```json\n{"parties":[],"facts":[]}\n```';
    reply = { body: { choices: [{ message: { content: raw } }] } };
    await expect(provider().extract(CONTEXT)).resolves.toBe(raw);
  });

  it('throws on an empty model output instead of returning an empty string', async () => {
    reply = { body: { choices: [{ message: { content: '' } }] } };
    await expect(provider().extract(CONTEXT)).rejects.toThrow(
      /AI extraction returned an empty completion for model gpt-4o-mini/,
    );
  });

  it('throws with the status on an HTTP error', async () => {
    reply = { status: 429, text: 'rate limited' };
    await expect(provider().extract(CONTEXT)).rejects.toThrow(
      /AI extraction returned HTTP 429: rate limited/,
    );
  });
});

describe('ExtractionProvider attempts', () => {
  it('makes exactly one attempt on a network error', async () => {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      throw new TypeError('fetch failed');
    });
    await expect(provider().extract(CONTEXT)).rejects.toThrow(/AI extraction request failed/);
    expect(calls).toHaveLength(1);
  }, 15_000);

  it('makes exactly one attempt on a retryable HTTP status', async () => {
    reply = { status: 503, text: 'busy' };
    await expect(provider().extract(CONTEXT)).rejects.toThrow(/HTTP 503/);
    expect(calls).toHaveLength(1);
  }, 15_000);
});

describe.each(['openai', 'anthropic', 'litellm'] as const)(
  '%s extraction against an HTTP server',
  (providerName) => {
    it('sends the provider-specific request and extracts the response', async () => {
      vi.unstubAllGlobals();
      let received: Record<string, unknown> = {};
      let authorization: string | undefined;
      let path: string | undefined;
      let method: string | undefined;
      const directory = await mkdtemp(join(tmpdir(), 'lc-draft-parity-'));
      const filePath = join(directory, 'evidence.txt');
      await writeFile(filePath, 'Contratto di fornitura.');
      const server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        received = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
        authorization = request.headers.authorization;
        path = request.url;
        method = request.method;
        response.setHeader('Content-Type', 'application/json');
        const content = JSON.stringify({
          parties: [],
          facts: [{ id: 'fact-1', statement: 'Fornitura concordata.', sources: [0] }],
          issues: [],
          timeline: [],
          evidence: [],
          lawReferences: [],
        });
        response.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing server address');
        const extraction = new ExtractionProvider({
          provider: providerName,
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          model: 'test-model',
          ...(providerName === 'litellm' ? {} : { apiKey: 'test-key' }),
        });
        const result = await new ExtractionPipeline({ aiProvider: extraction }).run(
          'case-1',
          [
            {
              filePath,
              format: 'text',
              sizeBytes: Buffer.byteLength('Contratto di fornitura.'),
              side: 'attore',
              classification: 'claim',
            },
          ],
          'civil',
          'attore',
        );
        expect(result.success).toBe(true);
        expect(result.dossier?.facts).toEqual([
          expect.objectContaining({ statement: 'Fornitura concordata.', sources: [0] }),
        ]);
        expect(method).toBe('POST');
        expect(path).toBe('/v1/chat/completions');
        expect(received.model).toBe('test-model');
        expect(JSON.stringify(received.messages)).toContain('Contratto di fornitura.');
        expect(received[providerName === 'openai' ? 'max_completion_tokens' : 'max_tokens']).toBe(
          16384,
        );
        expect(received).not.toHaveProperty(
          providerName === 'openai' ? 'max_tokens' : 'max_completion_tokens',
        );
        if (providerName === 'anthropic') expect(received).not.toHaveProperty('response_format');
        else expect(received.response_format).toEqual({ type: 'json_object' });
        expect(received).not.toHaveProperty('temperature');
        expect(authorization).toBe(providerName === 'litellm' ? undefined : 'Bearer test-key');
      } finally {
        server.close();
        await once(server, 'close');
        await rm(directory, { recursive: true, force: true });
      }
    });

    it('reports HTTP errors without producing a dossier', async () => {
      vi.unstubAllGlobals();
      const directory = await mkdtemp(join(tmpdir(), 'lc-draft-parity-error-'));
      const filePath = join(directory, 'evidence.txt');
      await writeFile(filePath, 'Contratto di fornitura.');
      let requests = 0;
      const server = createServer((_request, response) => {
        requests += 1;
        response.writeHead(401, { 'Content-Type': 'text/plain' });
        response.end('invalid credentials');
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing server address');
        const extraction = new ExtractionProvider({
          provider: providerName,
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          model: 'test-model',
          apiKey: 'test-key',
        });
        const result = await new ExtractionPipeline({ aiProvider: extraction }).run(
          'case-1',
          [
            {
              filePath,
              format: 'text',
              sizeBytes: Buffer.byteLength('Contratto di fornitura.'),
              side: 'attore',
              classification: 'claim',
            },
          ],
          'civil',
          'attore',
        );
        expect(result.success).toBe(false);
        expect(result.dossier).toBeNull();
        expect(result.events.find((event) => event.status === 'failed')?.message).toContain(
          'HTTP 401',
        );
        expect(requests).toBe(1);
      } finally {
        server.close();
        await once(server, 'close');
        await rm(directory, { recursive: true, force: true });
      }
    });
  },
);
