import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { createApiServer, type ApiServer } from '../../src/api/server.js';
import { closeDb, openTestDb } from '../../src/db/index.js';

const token = 'a'.repeat(64);
/** The key `lc serve` generated for this server process and printed in the GUI link. */
const GUI_KEY = randomBytes(32).toString('hex');
const directory = mkdtempSync(join(tmpdir(), 'legal-council-gui-'));
let server: ApiServer;
let base: string;

beforeAll(async () => {
  mkdirSync(join(directory, 'assets'));
  writeFileSync(join(directory, 'index.html'), '<div>GUI</div>');
  writeFileSync(join(directory, 'assets', 'app.js'), 'export default 1');
  writeFileSync(join(directory, 'secret.txt'), 'inside');
  symlinkSync('/etc/passwd', join(directory, 'assets', 'outside.txt'));
  server = createApiServer({
    db: openTestDb(),
    token,
    guiDir: directory,
    guiKey: GUI_KEY,
    logger: () => {},
  });
  base = (await server.listen(0)).url;
});

afterAll(async () => {
  await server.close();
  closeDb();
  rmSync(directory, { recursive: true, force: true });
});

function raw(path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, { headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

function postKey(
  body: unknown,
  headers: Record<string, string> = {},
  rawBody?: string,
): Promise<Response> {
  return fetch(`${base}/__local-token`, {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', ...headers },
    body: rawBody ?? JSON.stringify(body),
  });
}

describe('same-origin GUI', () => {
  it('serves assets and SPA routes without replacing missing assets or API routes', async () => {
    const index = await fetch(base);
    expect(await index.text()).toBe('<div>GUI</div>');
    expect(index.headers.get('content-type')).toMatch(/^text\/html/);
    const asset = await fetch(`${base}/assets/app.js`);
    expect(asset.headers.get('content-type')).toMatch(/^text\/javascript/);
    expect(await asset.text()).toBe('export default 1');
    expect(await (await fetch(`${base}/cases/123`)).text()).toBe('<div>GUI</div>');
    expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);
    expect((await fetch(`${base}/api/v1/missing`)).status).toBe(404);
    expect((await fetch(`${base}/api/v1/cases`)).status).toBe(401);
    expect((await fetch(`${base}/assets/app.js`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${base}/assets/app.js`, { method: 'HEAD' })).status).toBe(200);
  });

  it('refuses traversal, outside symlinks and untrusted hosts', async () => {
    expect(await raw('/assets/%2e%2e%2f..%2fetc%2fpasswd')).toBe(404);
    expect(await raw('/assets/outside.txt')).toBe(404);
    expect(await raw('/__local-token', { Host: 'evil.example' })).toBe(403);
  });

  it('refuses the key of an earlier server process, and any key derived from the token', async () => {
    // A restart with the same token file: the old tab's key, or one computed from the token, gets nothing.
    const restarted = createApiServer({
      db: openTestDb(),
      token,
      guiDir: directory,
      logger: () => {},
    });
    const url = (await restarted.listen(0)).url;
    const derived = createHmac('sha256', token).update('legal-council-gui-session').digest('hex');
    try {
      for (const key of [GUI_KEY, derived]) {
        const response = await fetch(`${url}/__local-token`, {
          method: 'POST',
          headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ key }),
        });
        expect(response.status).toBe(403);
        expect(await response.text()).not.toContain(token);
      }
    } finally {
      await restarted.close();
    }
  });

  it('answers 405 to any GET of the token, so no stored credential can fetch it', async () => {
    expect(await raw('/__local-token', { 'Sec-Fetch-Site': 'same-origin' })).toBe(405);
    expect(
      await raw('/__local-token', {
        'Sec-Fetch-Site': 'same-origin',
        Origin: base,
        Cookie: `lc_gui=${GUI_KEY}`,
      }),
    ).toBe(405);
    const put = await fetch(`${base}/__local-token`, {
      method: 'PUT',
      headers: { 'Sec-Fetch-Site': 'same-origin' },
    });
    expect(put.status).toBe(405);
  });

  it('hands the token, and no cookie, to a POST that presents the key from the link', async () => {
    const response = await postKey({ key: GUI_KEY }, { Origin: base });
    expect(response.status).toBe(200);
    const { token: guiToken } = (await response.json()) as { token: string };
    expect(guiToken).toMatch(/^[0-9a-f]{64}$/);
    expect(guiToken).not.toBe(token);
    const cases = (url: string, bearer: string) =>
      fetch(`${url}/api/v1/cases`, { headers: { Authorization: `Bearer ${bearer}` } });
    expect((await cases(base, guiToken)).status).toBe(200);
    const restarted = createApiServer({ db: openTestDb(), token, guiDir: directory });
    try {
      const { url } = await restarted.listen(0);
      expect((await cases(url, guiToken)).status).toBe(401);
      expect((await cases(url, token)).status).toBe(200);
    } finally {
      await restarted.close();
    }
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('refuses a POST with a wrong, missing or oversized key', async () => {
    expect((await postKey({ key: 'f'.repeat(64) })).status).toBe(403);
    expect((await postKey({ key: GUI_KEY.toUpperCase() })).status).toBe(403);
    expect((await postKey({})).status).toBe(403);
    expect((await postKey({ key: GUI_KEY }, {}, 'x'.repeat(4096))).status).toBe(413);
    expect((await postKey({ key: GUI_KEY }, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect((await postKey({ key: GUI_KEY }, { Origin: 'http://evil.example' })).status).toBe(403);
    const curl = await fetch(`${base}/__local-token`, {
      method: 'POST',
      body: JSON.stringify({ key: GUI_KEY }),
    });
    expect(curl.status).toBe(403);
  });

  it('refuses a POST with the right key from another origin or without fetch metadata', async () => {
    const refusedHeaders: Record<string, string>[] = [
      { 'Sec-Fetch-Site': 'cross-site' },
      { 'Sec-Fetch-Site': 'same-site' },
      { Origin: 'http://localhost:5173', 'Sec-Fetch-Site': 'same-origin' },
      { Origin: 'http://evil.example', 'Sec-Fetch-Site': 'same-origin' },
    ];
    for (const headers of refusedHeaders) {
      expect((await postKey({ key: GUI_KEY }, headers)).status).toBe(403);
    }
  });

  it('forbids framing, foreign scripts and foreign connections on every GUI response', async () => {
    const responses = [
      await fetch(base),
      await fetch(`${base}/index.html`),
      await fetch(`${base}/cases/123`),
      await fetch(`${base}/assets/app.js`),
      await fetch(`${base}/assets/app.js`, { method: 'HEAD' }),
      await fetch(`${base}/assets/missing.js`),
      await postKey({ key: GUI_KEY }),
      await fetch(`${base}/__local-token`),
    ];
    for (const response of responses) {
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expect(response.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      const policy = (response.headers.get('content-security-policy') ?? '').split('; ');
      expect(policy).toEqual(
        expect.arrayContaining([
          "frame-ancestors 'none'",
          "default-src 'none'",
          "script-src 'self'",
          "connect-src 'self'",
        ]),
      );
    }
  });

  it('accepts the dynamically assigned same origin for authenticated API calls', async () => {
    const response = await fetch(`${base}/api/v1/cases`, {
      headers: { Origin: base, Authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(base);
  });

  it('does not trust a different loopback origin merely because its port matches', async () => {
    const port = new URL(base).port;
    const response = await fetch(`${base}/api/v1/cases`, {
      headers: {
        Origin: `http://localhost:${port}`,
        Authorization: `Bearer ${token}`,
      },
    });
    expect(response.status).toBe(403);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('rejects malformed request targets without stopping the server', async () => {
    expect(await raw('//evil.example/__local-token')).toBe(400);
    expect(await raw('/\\evil.example/__local-token')).toBe(400);
    const response = await new Promise<number>((resolve, reject) => {
      const req = request(base, { path: 'http://[' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(response).toBe(400);
    expect((await postKey({ key: GUI_KEY })).status).toBe(200);
  });
});
