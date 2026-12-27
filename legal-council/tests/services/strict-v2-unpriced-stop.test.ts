import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb, openDb } from '../../src/db/connection.js';
import { getRunById, sumRunningCaps } from '../../src/db/runs.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { createCaseRecord } from '../../src/services/cases.js';
import { editDossier, finalizeCaseDossier } from '../../src/services/dossier.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { createRunRecord } from '../../src/services/run-estimate.js';
import { getRunView } from '../../src/services/run-reads.js';
import { startProductionStrictV2ConfiguredLaunch } from '../../src/services/run-spawn.js';
import { setConfigValue } from '../../src/services/settings.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const productionChild = fileURLToPath(
  new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url),
);

afterEach(() => {
  closeDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('a configured run whose request cannot be priced', () => {
  it('stops without sending, releases its reservation and says why', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-unpriced-stop-'));
    let requests = 0;
    const server = http.createServer((request, response) => {
      requests++;
      request.resume();
      response.writeHead(500).end();
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing server address');
      for (const name of [
        'DEFAULT_PROVIDER',
        'DEFAULT_MODEL',
        'LITELLM_BASE_URL',
        'GLOBAL_BUDGET_USD',
      ])
        vi.stubEnv(`LC_CONFIG_${name}`, undefined);
      vi.stubEnv('LITELLM_API_KEY', 'local-proxy-test-key');
      const db = openDb({ path: join(directory, 'run.sqlite') });
      prepareStrictV2Writer(db);
      setConfigValue(db, 'default_provider', 'litellm');
      setConfigValue(db, 'default_model', 'gpt-6-luna');
      setConfigValue(db, 'litellm_base_url', `http://127.0.0.1:${address.port}/v1`);
      setConfigValue(db, 'global_budget_usd', '100');
      createCaseRecord(db, {
        id: 'case',
        procedure_type: 'civil',
        role: 'attore',
        proceeding_start_date: '2024-01-15',
      });
      // Every prompt carries the dossier, so each one exceeds the 300,000-token input limit.
      editDossier(db, 'case', { facts: 'Il convenuto non ha pagato. '.repeat(12_000) });
      finalizeCaseDossier(db, 'case');
      const run = createRunRecord(db, 'case', { procedureId: 'civil_ordinary', nRuns: 1 });
      const spawn = exitWorker.spawnStrictV2HandshakenExitWorker;
      vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(
        (binding, command, _args, options, timeout, startup, gated, graceful) =>
          spawn(
            binding,
            command,
            [viteNode, productionChild],
            options,
            timeout,
            startup,
            gated,
            graceful,
          ),
      );
      const registry = new LaunchRegistry();
      const handle = await startProductionStrictV2ConfiguredLaunch(
        db,
        run.id,
        { registry },
        'litellm',
      );
      const outcome = await handle.done;
      expect(outcome).toMatchObject({
        status: 'stopped',
        total_spend_usd: 0,
        error_message: expect.stringMatching(/could not be priced.*nothing was sent/i),
      });
      expect(requests).toBe(0);
      expect(getRunById(db, run.id)?.status).toBe('stopped');
      // The reason is stored, so GET /runs/:id shows it after the launch handle is gone.
      expect(getRunView(db, run.id, registry)).toMatchObject({
        status: 'stopped',
        error_message: outcome.error_message,
      });
      expect(sumRunningCaps(db)).toBe(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      closeDb();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
