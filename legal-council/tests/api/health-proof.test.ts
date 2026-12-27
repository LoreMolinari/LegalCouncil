/**
 * GET /health?challenge=... proves the server holds the API token without revealing it, so
 * `lc room` can tell `lc serve` from another local process squatting the port.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { openTestDb, closeDb } from '../../src/db/index.js';
import { createApiServer, type ApiServer } from '../../src/api/server.js';

const TOKEN = 'd'.repeat(64);
let server: ApiServer;
let base: string;

async function health(
  query: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/api/v1/health${query}`, { headers });
  return { status: res.status, json: await res.json() };
}

const expectedProof = (challenge: string, address: string, port: number) =>
  createHmac('sha256', TOKEN)
    .update(`legal-council-health:${challenge}|${address}|${port}`)
    .digest('hex');

beforeAll(async () => {
  server = createApiServer({ db: openTestDb(), token: TOKEN, logger: () => {} });
  base = (await server.listen(0, '127.0.0.1')).url;
});

afterAll(async () => {
  await server.close();
  closeDb();
});

describe('GET /health challenge proof', () => {
  it('binds the proof to the address and port the server socket accepted the request on', async () => {
    const challenge = '0123456789abcdef'.repeat(4);
    const port = Number(new URL(base).port);
    const res = await health(`?challenge=${challenge}`);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      status: 'ok',
      api_version: 'v1',
      address: '127.0.0.1',
      port,
      proof: expectedProof(challenge, '127.0.0.1', port),
    });
  });

  it('takes the address from the socket, never from the Host header', async () => {
    const challenge = 'ab'.repeat(16);
    const port = Number(new URL(base).port);
    const res = await health(`?challenge=${challenge}`, { Host: `localhost:${port}` });
    expect(res.json.address).toBe('127.0.0.1');
    expect(res.json.proof).toBe(expectedProof(challenge, '127.0.0.1', port));
  });

  it('keeps the plain health response without a challenge', async () => {
    const res = await health('');
    expect(res.status).toBe(200);
    expect(res.json.status).toBe('ok');
    expect(res.json).not.toHaveProperty('proof');
    expect(res.json).not.toHaveProperty('address');
  });

  it('accepts challenges of 32 and 128 hex characters', async () => {
    for (const challenge of ['a'.repeat(32), 'F'.repeat(128)]) {
      expect((await health(`?challenge=${challenge}`)).status, challenge).toBe(200);
    }
  });

  it.each([
    ['too short', 'a'.repeat(31)],
    ['too long', 'a'.repeat(129)],
    ['not hex', 'g'.repeat(32)],
    ['empty', ''],
  ])('rejects a %s challenge with 400 and no proof', async (_label, challenge) => {
    const res = await health(`?challenge=${challenge}`);
    expect(res.status).toBe(400);
    expect(res.json).not.toHaveProperty('proof');
  });
});
