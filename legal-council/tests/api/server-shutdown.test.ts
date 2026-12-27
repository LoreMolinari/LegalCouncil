import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../../src/api/server.js';
import { createRouteTable } from '../../src/api/routes.js';
import { route } from '../../src/api/route-definitions.js';
import { closeDb, openTestDb } from '../../src/db/index.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';

describe('API shutdown', () => {
  it('waits for in-flight admission before stopping registered work', async () => {
    const db = openTestDb();
    const registry = new LaunchRegistry();
    let enter!: () => void;
    let proceed!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    const stop = vi.fn();
    const routes = createRouteTable([
      route('POST', '/delayed-admission', async (ctx) => {
        enter();
        await gate;
        ctx.registry.register('root', { stopGracefully: stop, done: Promise.resolve() });
        return { status: 200, body: {} };
      }),
    ]);
    const server = createApiServer({
      db,
      token: 'token',
      launchRegistry: registry,
      routes,
      logger: () => {},
    });
    try {
      const { url } = await server.listen(0);
      const request = fetch(`${url}/api/v1/delayed-admission`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: '{}',
      }).catch(() => undefined);
      await entered;
      const closing = server.close();
      expect(server.close()).toBe(closing);
      await expect(server.listen(0)).rejects.toThrow(/shutting down/);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stop).not.toHaveBeenCalled();
      proceed();
      await closing;
      await request;
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      proceed();
      await server.close();
      closeDb();
    }
  });
});
