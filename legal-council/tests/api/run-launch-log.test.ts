import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_ROUTES } from '../../src/api/run-routes.js';
import { createRouteTable } from '../../src/api/routes.js';
import { createApiServer } from '../../src/api/server.js';
import { closeDb, openTestDb } from '../../src/db/index.js';
import * as runLaunch from '../../src/services/run-launch.js';
import * as runReads from '../../src/services/run-reads.js';
import { setConfigValue } from '../../src/services/settings.js';

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
});

describe('launch outcome logging', () => {
  it('logs a failed outcome save without the home path', async () => {
    const home = process.env.HOME ?? '/Users/someone';
    vi.spyOn(runLaunch, 'startLaunch').mockImplementation(
      async () =>
        ({
          runId: 'run-1',
          done: Promise.reject(new Error(`EACCES: open '${home}/.legal-council/Tizio.txt'`)),
        }) as Awaited<ReturnType<typeof runLaunch.startLaunch>>,
    );
    vi.spyOn(runReads, 'getRunView').mockReturnValue({ id: 'run-1' } as never);
    const logged: string[] = [];
    const db = openTestDb();
    setConfigValue(db, 'default_provider', 'mock');
    const server = createApiServer({
      db,
      token: 'test-token',
      routes: createRouteTable(RUN_ROUTES),
      logger: (message) => logged.push(message),
    });
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const { url } = await server.listen(0);
      const response = await fetch(`${url}/api/v1/runs/run-1/launch`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          confirm_cost: true,
          expected_provider: 'mock',
          expected_model: 'mock',
          expected_base_url: '',
        }),
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(response.status).toBe(202);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain('EACCES');
      expect(logged[0]).not.toContain(home);
    } finally {
      write.mockRestore();
      await server.close();
    }
  });
});
