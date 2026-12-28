import { afterEach, describe, expect, it } from 'vitest';
import { createApiServer, type ApiServer } from '../../src/api/server.js';
import { closeDb, openTestDb } from '../../src/db/index.js';

let server: ApiServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  closeDb();
});

describe('listening address', () => {
  it('reports the bound address for localhost, not the ambiguous name', async () => {
    server = createApiServer({ db: openTestDb(), token: 'e'.repeat(64), logger: () => {} });
    const { url, port } = await server.listen(0, 'localhost');
    // Another local user can bind the other loopback family on this port, so a link that says
    // localhost could open their server.
    expect([`http://127.0.0.1:${port}`, `http://[::1]:${port}`]).toContain(url);
    expect((await fetch(`${url}/api/v1/health`)).status).toBe(200);
  });
});
