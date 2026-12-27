import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiServer, DEV_ALLOWED_ORIGINS, type ApiServer } from '../../src/api/server.js';
import { createRouteTable } from '../../src/api/routes.js';
import { route } from '../../src/api/route-definitions.js';
import { closeDb, openTestDb } from '../../src/db/index.js';

const token = 'c'.repeat(64);
const origin = DEV_ALLOWED_ORIGINS[0]!;
const home = process.env.HOME ?? '/Users/someone';
const logged: string[] = [];
let server: ApiServer;
let base: string;

beforeAll(async () => {
  const routes = createRouteTable([
    route('GET', '/export', () => ({
      status: 200,
      binary: Buffer.from('bytes'),
      contentType: 'application/octet-stream',
      filename: 'export.json',
    })),
    route('GET', '/boom', () => {
      throw new Error(`ENOENT: no such file, open '${home}/.legal-council/documents/Tizio.pdf'`);
    }),
  ]);
  server = createApiServer({
    db: openTestDb(),
    token,
    routes,
    allowedOrigins: [origin],
    logger: (message) => logged.push(message),
  });
  base = (await server.listen(0)).url;
});

afterAll(async () => {
  await server.close();
  closeDb();
});

describe('cross-origin requests', () => {
  it('lets the preflight send the raw upload metadata headers', async () => {
    const response = await fetch(`${base}/api/v1/cases/c1/documents`, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers':
          'authorization, content-type, x-document-filename, x-document-side, x-document-classification',
      },
    });

    expect(response.status).toBe(204);
    const allowed = (response.headers.get('access-control-allow-headers') ?? '')
      .toLowerCase()
      .split(/\s*,\s*/);
    expect(allowed).toEqual(
      expect.arrayContaining([
        'authorization',
        'content-type',
        'x-document-filename',
        'x-document-side',
        'x-document-classification',
      ]),
    );
  });

  it('exposes Content-Disposition to a cross-origin download', async () => {
    const response = await fetch(`${base}/api/v1/export`, {
      headers: { Origin: origin, Authorization: `Bearer ${token}` },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-expose-headers')).toMatch(/content-disposition/i);
  });
});

describe('internal error logging', () => {
  it('logs the error without the home path', async () => {
    logged.length = 0;
    const response = await fetch(`${base}/api/v1/boom`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(response.status).toBe(500);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('ENOENT');
    expect(logged[0]).not.toContain(home);
  });
});
