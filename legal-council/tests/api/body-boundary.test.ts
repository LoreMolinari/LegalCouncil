import { request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiServer, type ApiServer } from '../../src/api/server.js';
import { MAX_JSON_BODY_BYTES } from '../../src/api/routes.js';
import { closeDb, openTestDb } from '../../src/db/index.js';
import { osKeychainStore, setKeyStore } from '../../src/engine/providers/keychain.js';
import { createMemoryStore } from '../helpers/key-stores.js';

const TOKEN = 'd'.repeat(64);
const TWO_MB = 2 * MAX_JSON_BODY_BYTES;
let server: ApiServer;
let port: number;

beforeAll(async () => {
  // The DELETE key route must never reach the real keychain.
  setKeyStore(createMemoryStore(new Map()));
  server = createApiServer({ db: openTestDb(), token: TOKEN, logger: () => {} });
  port = (await server.listen(0, '127.0.0.1')).port;
});

afterAll(async () => {
  await server.close();
  closeDb();
  setKeyStore(osKeychainStore);
});

interface Sent {
  status: number;
  code?: string;
}

/** Sends with node:http so the test controls Content-Length versus chunked encoding. */
function send(
  method: string,
  path: string,
  body: Buffer | string,
  options: { chunked?: boolean; contentType?: string } = {},
): Promise<Sent> {
  const bytes = typeof body === 'string' ? Buffer.from(body) : body;
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    Authorization: `Bearer ${TOKEN}`,
    'Content-Type': options.contentType ?? 'application/json',
  };
  if (options.chunked) headers['Transfer-Encoding'] = 'chunked';
  else headers['Content-Length'] = String(bytes.length);
  return new Promise((resolve, reject) => {
    const req = request({ port, method, path: `/api/v1${path}`, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let code: string | undefined;
        try {
          code = (JSON.parse(text) as { error?: { code?: string } }).error?.code;
        } catch {
          code = undefined;
        }
        resolve({ status: res.statusCode ?? 0, code });
      });
    });
    // The server may answer and close before the whole body is written.
    req.on('error', reject);
    if (options.chunked) {
      for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
        req.write(bytes.subarray(offset, offset + 64 * 1024));
      }
      req.end();
    } else {
      req.end(bytes);
    }
  });
}

async function createCase(id: string): Promise<void> {
  const created = await send(
    'POST',
    '/cases',
    JSON.stringify({
      id,
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    }),
  );
  expect(created.status).toBe(201);
}

describe('body checks at the server boundary', () => {
  it('refuses a 2 MB body to dossier finalize with 413, even though the route reads no body', async () => {
    await createCase('boundary-finalize');
    const res = await send('POST', '/cases/boundary-finalize/dossier/finalize', 'x'.repeat(TWO_MB));
    expect(res).toEqual({ status: 413, code: 'payload_too_large' });
  });

  it('refuses a chunked 2 MB body without Content-Length with 413', async () => {
    const res = await send('POST', '/cases/boundary-finalize/dossier/reopen', 'x'.repeat(TWO_MB), {
      chunked: true,
    });
    expect(res).toEqual({ status: 413, code: 'payload_too_large' });
  });

  it('refuses a non-JSON body to run stop with 400 invalid_json before the route runs', async () => {
    const res = await send('POST', '/runs/run-missing/stop', 'not json');
    expect(res).toEqual({ status: 400, code: 'invalid_json' });
  });

  it('refuses a non-JSON body to a DELETE route with 400 invalid_json', async () => {
    const res = await send('DELETE', '/providers/openai/key', 'not json');
    expect(res).toEqual({ status: 400, code: 'invalid_json' });
  });

  it('refuses a 2 MB body to POST insights with 413', async () => {
    const res = await send('POST', '/cases/boundary-finalize/insights', '{}'.padEnd(TWO_MB, ' '));
    expect(res).toEqual({ status: 413, code: 'payload_too_large' });
  });

  it('still accepts an empty body on a route that reads none', async () => {
    const res = await send('POST', '/runs/run-missing/stop', '');
    expect(res).toEqual({ status: 404, code: 'not_found' });
  });

  it('still accepts a JSON object on a route that reads none', async () => {
    const res = await send('POST', '/runs/run-missing/stop', '{}');
    expect(res).toEqual({ status: 404, code: 'not_found' });
  });

  it('still answers an empty body on a route that needs one with 400 validation_failed', async () => {
    const res = await send('POST', '/cases', '');
    expect(res).toEqual({ status: 400, code: 'validation_failed' });
  });

  it('refuses a raw upload whose Content-Length is over 50 MB before reading it', async () => {
    await createCase('boundary-raw');
    const req = request({
      port,
      method: 'POST',
      path: '/api/v1/cases/boundary-raw/documents/raw',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(60 * 1024 * 1024),
        'X-Document-Filename': 'a.txt',
        'X-Document-Side': 'attore',
        'X-Document-Classification': 'other',
      },
    });
    const status = await new Promise<number>((resolve, reject) => {
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.write('x');
    });
    req.destroy();
    expect(status).toBe(413);
  });
});
