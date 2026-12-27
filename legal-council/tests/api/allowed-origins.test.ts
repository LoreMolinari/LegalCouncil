import { afterAll, describe, expect, it } from 'vitest';
import { createApiServer, DEV_ALLOWED_ORIGINS } from '../../src/api/server.js';
import { closeDb, openTestDb } from '../../src/db/index.js';

const token = 'b'.repeat(64);

afterAll(() => closeDb());

function create(origins: string[]) {
  return createApiServer({ db: openTestDb(), token, allowedOrigins: origins, logger: () => {} });
}

describe('allowed origins (--allow-origin)', () => {
  it('accepts the dev origins and well-formed http(s) origins', () => {
    expect(() =>
      create([
        ...DEV_ALLOWED_ORIGINS,
        'https://gui.example',
        'http://[::1]:3000',
        'http://localhost:8080',
      ]),
    ).not.toThrow();
  });

  it.each([
    '*',
    'null',
    'localhost:3000',
    'ftp://localhost:3000',
    'file:///tmp/gui',
    'http://localhost:3000/',
    'http://localhost:3000/path',
    'http://localhost:3000?x=1',
    'http://user:pw@localhost:3000',
    'HTTP://LOCALHOST:3000',
    'http://localhost:80',
    ' http://localhost:3000',
    '',
  ])('refuses the malformed origin %j', (origin) => {
    expect(() => create([origin])).toThrow(/Invalid allowed origin/);
  });
});

describe('Vite dev origins', () => {
  async function statusFor(origins: string[] | undefined, origin: string): Promise<number> {
    const server = createApiServer({
      db: openTestDb(),
      token,
      ...(origins ? { allowedOrigins: origins } : {}),
      logger: () => {},
    });
    const { url } = await server.listen(0, '127.0.0.1');
    try {
      return (await fetch(`${url}/api/v1/health`, { headers: { Origin: origin } })).status;
    } finally {
      await server.close();
    }
  }

  it('are refused unless explicitly allowed (lc serve --dev)', async () => {
    for (const origin of DEV_ALLOWED_ORIGINS) {
      expect(await statusFor(undefined, origin)).toBe(403);
      expect(await statusFor(DEV_ALLOWED_ORIGINS, origin)).toBe(200);
    }
  });

  it('still allow the served origin with no allowlist', async () => {
    const server = createApiServer({ db: openTestDb(), token, logger: () => {} });
    const { url } = await server.listen(0, '127.0.0.1');
    try {
      expect((await fetch(`${url}/api/v1/health`, { headers: { Origin: url } })).status).toBe(200);
    } finally {
      await server.close();
    }
  });
});
