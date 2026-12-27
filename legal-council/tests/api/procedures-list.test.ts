/**
 * GET /procedures through the real HTTP API: each entry carries the procedure type, so a client
 * can offer only the procedures that apply to a case.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { openTestDb, closeDb } from '../../src/db/index.js';
import { createApiServer, type ApiServer } from '../../src/api/server.js';

const TOKEN = 'c'.repeat(64);

let base: string;
let server: ApiServer;

beforeAll(async () => {
  const db = openTestDb();
  server = createApiServer({ db, token: TOKEN, logger: () => {} });
  base = (await server.listen(0, '127.0.0.1')).url;
});

afterAll(async () => {
  await server.close();
  closeDb();
});

describe('GET /procedures', () => {
  it('reports the type of each bundled procedure', async () => {
    const res = await fetch(`${base}/api/v1/procedures`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { procedures: Array<{ id: string; type?: string }> };
    const types = Object.fromEntries(body.procedures.map((p) => [p.id, p.type]));
    expect(types).toMatchObject({ civil_ordinary: 'civil', penal_dibattimento: 'penal' });
  });
});
