import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiServer, type ApiServer } from '../../src/api/server.js';
import {
  MAX_JSON_BODY_BYTES,
  MAX_LARGE_JSON_BODY_BYTES,
  createRouteTable,
} from '../../src/api/routes.js';
import { closeDb, openTestDb } from '../../src/db/index.js';

const TOKEN = 'c'.repeat(64);
const OVER_DEFAULT = MAX_JSON_BODY_BYTES + 64 * 1024;
let server: ApiServer;
let base: string;

beforeAll(async () => {
  server = createApiServer({ db: openTestDb(), token: TOKEN, logger: () => {} });
  base = `${(await server.listen(0, '127.0.0.1')).url}/api/v1`;
});

afterAll(async () => {
  await server.close();
  closeDb();
});

function send(method: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function createCase(id: string): Promise<void> {
  const res = await send('POST', '/cases', {
    id,
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  expect(res.status).toBe(201);
}

describe('JSON body limits', () => {
  it('uses the small default everywhere except the document upload and dossier edit', () => {
    expect(MAX_JSON_BODY_BYTES).toBe(1024 * 1024);
    const large = createRouteTable()
      .filter((route) => route.maxBodyBytes !== MAX_JSON_BODY_BYTES)
      .map((route) => `${route.method} ${route.path}`);
    expect(large.sort()).toEqual([
      'POST /api/v1/cases/:caseId/documents',
      'PUT /api/v1/cases/:caseId/dossier',
    ]);
    for (const route of createRouteTable()) {
      expect([MAX_JSON_BODY_BYTES, MAX_LARGE_JSON_BODY_BYTES]).toContain(route.maxBodyBytes);
    }
  });

  it('refuses a JSON body over 1 MB on an ordinary route with 413 payload_too_large', async () => {
    const res = await send('POST', '/cases', { name: 'x'.repeat(OVER_DEFAULT) });
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'payload_too_large',
    );
  });

  it('accepts a dossier edit over 1 MB', async () => {
    await createCase('body-limit-dossier');
    const facts = 'Fatti. '.repeat(Math.ceil(OVER_DEFAULT / 7));
    const res = await send('PUT', '/cases/body-limit-dossier/dossier', { facts });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { dossier: { facts: string } }).dossier.facts).toBe(facts);
  });

  it('accepts a base64 document upload over 1 MB', async () => {
    await createCase('body-limit-upload');
    const text = 'Il contratto è stato firmato il 15/01/2024. '.repeat(
      Math.ceil(OVER_DEFAULT / 40),
    );
    const res = await send('POST', '/cases/body-limit-upload/documents', {
      filename: 'atto.txt',
      side: 'attore',
      classification: 'other',
      content_base64: Buffer.from(text, 'utf8').toString('base64'),
    });
    expect(res.status).toBe(201);
  });
});
