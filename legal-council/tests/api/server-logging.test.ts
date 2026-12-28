import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiServer, type ApiServer } from '../../src/api/server.js';
import { createRouteTable } from '../../src/api/routes.js';
import { route } from '../../src/api/route-definitions.js';
import { closeDb, openTestDb } from '../../src/db/index.js';

const token = 'test-token';
let server: ApiServer;
let base: string;
const logged: string[] = [];
const home = process.env.HOME ?? '/Users/someone';

beforeAll(async () => {
  const db = openTestDb();
  const routes = createRouteTable([
    route('GET', '/cases/:caseId/runs/:runId', () => ({ status: 200, body: { ok: true } })),
    route('GET', '/noisy', (ctx) => {
      ctx.log(`Could not read ${home}/Documents/Tizio.pdf with sk-ant-abcdefgh12345678`);
      return { status: 200, body: { ok: true } };
    }),
  ]);
  server = createApiServer({ db, token, routes, logger: (message) => logged.push(message) });
  base = (await server.listen(0)).url;
});

afterAll(async () => {
  await server.close();
  closeDb();
});

describe('request completion logging', () => {
  it('logs matched routes and redacted identifiers after the response', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const response = await fetch(
        `${base}/api/v1/cases/sk-secret12345/runs/run-123?secret=hidden`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      expect(response.status).toBe(200);
      expect(write).toHaveBeenCalledTimes(1);
      const entry = JSON.parse(String(write.mock.calls[0][0]));
      expect(entry).toMatchObject({
        method: 'GET',
        route: '/api/v1/cases/:caseId/runs/:runId',
        status: 200,
        caseId: '[redacted]',
        runId: 'run-123',
      });
      expect(entry.reqId).toEqual(expect.any(String));
      expect(entry.duration).toEqual(expect.any(Number));
      expect(JSON.stringify(entry)).not.toContain('hidden');
    } finally {
      write.mockRestore();
    }
  });

  it('escapes terminal control characters from the request path', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await fetch(`${base}/zz%C2%9B31m%7F%1B[0m`);
      const line = String(write.mock.calls[0][0]);
      // eslint-disable-next-line no-control-regex
      expect(line).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
      expect(JSON.parse(line).route).toContain('\u009b31m');
    } finally {
      write.mockRestore();
    }
  });

  it('logs the pathname as a fallback when route parameter decoding fails', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const response = await fetch(`${base}/api/v1/cases/%E0%A4/runs/run-123`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(400);
      expect(write).toHaveBeenCalledTimes(1);
      const entry = JSON.parse(String(write.mock.calls[0][0]));
      expect(entry).toMatchObject({
        method: 'GET',
        route: '/api/v1/cases/%E0%A4/runs/run-123',
        status: 400,
      });
      expect(entry).not.toHaveProperty('caseId');
      expect(entry).not.toHaveProperty('runId');
    } finally {
      write.mockRestore();
    }
  });
});

describe('route logging', () => {
  it('redacts home paths and key-shaped strings in every message a route logs', async () => {
    logged.length = 0;
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const response = await fetch(`${base}/api/v1/noisy`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
    } finally {
      write.mockRestore();
    }
    expect(logged).toEqual(['Could not read ~/Documents/Tizio.pdf with [redacted]']);
  });

  it('redacts secrets and home paths in the logged pathname of an unmatched route', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const encodedHome = encodeURIComponent(`${home}/Documents/Tizio.pdf`);
      const response = await fetch(
        `${base}/api/v1/missing/sk-ant-abcdefgh12345678/${encodedHome}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(response.status).toBe(404);
      expect(write).toHaveBeenCalledTimes(1);
      const line = String(write.mock.calls[0][0]);
      expect(JSON.parse(line)).toMatchObject({ method: 'GET', status: 404 });
      expect(line).not.toContain('sk-ant-abcdefgh12345678');
      expect(line).not.toContain(home);
      expect(line).not.toContain(encodedHome);
    } finally {
      write.mockRestore();
    }
  });
});
