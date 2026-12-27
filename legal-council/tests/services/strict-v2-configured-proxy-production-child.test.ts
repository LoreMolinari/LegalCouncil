import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb, openDb } from '../../src/db/connection.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { readVerifiedStrictV2FinalSettlement } from '../../src/db/strict-v2-final-settlement.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { verifyStrictV2FinalSettlement } from '../../src/engine/strict-validator-v2-settlement.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { createRunRecord } from '../../src/services/run-estimate.js';
import { setConfigValue } from '../../src/services/settings.js';
import { prepareStrictV2ConfiguredLaunch } from '../../src/services/strict-v2-configured-preparation.js';
import { superviseStrictV2ConfiguredLaunch } from '../../src/services/strict-v2-configured-supervisor.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import * as workspace from '../../src/services/workspace.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const productionChild = fileURLToPath(
  new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url),
);
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };
const inputBound = { tokensPerByte: 1, framingTokens: 100 };
const key = 'local-proxy-test-key';

afterEach(() => {
  closeDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('configured LiteLLM production child over localhost', () => {
  it.each([
    { scenario: 'success with key', apiKey: key, ambiguous: false },
    { scenario: 'success without key', apiKey: undefined, ambiguous: false },
    { scenario: 'ambiguous response', apiKey: key, ambiguous: true },
    { scenario: 'graceful stop during request', apiKey: key, ambiguous: false, stop: true },
  ])(
    'handles $scenario with real preparation and child bootstrap',
    async ({ apiKey, ambiguous, stop }) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-proxy-production-child-'));
      const path = join(directory, 'run.sqlite');
      let pendingResponse: http.ServerResponse | undefined;
      let observeRequest!: () => void;
      const requestObserved = new Promise<void>((resolve) => {
        observeRequest = resolve;
      });
      const requests: Array<{
        url: string | undefined;
        authorization: string | undefined;
        body: string;
      }> = [];
      const server = http.createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => {
          body += chunk;
        });
        request.on('end', () => {
          requests.push({ url: request.url, authorization: request.headers.authorization, body });
          if (stop) {
            pendingResponse = response;
            observeRequest();
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            ambiguous
              ? '{'
              : JSON.stringify({
                  model: 'proxy-alias',
                  choices: [
                    {
                      finish_reason: 'stop',
                      message: { role: 'assistant', content: 'Local answer' },
                    },
                  ],
                  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                }),
          );
        });
      });
      let launch: ReturnType<typeof superviseStrictV2ConfiguredLaunch> | undefined;
      try {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string')
          throw new Error('Missing local server address');
        const db = openDb({ path });
        prepareStrictV2Writer(db);
        for (const name of [
          'DEFAULT_PROVIDER',
          'DEFAULT_MODEL',
          'LITELLM_BASE_URL',
          'GLOBAL_BUDGET_USD',
        ]) {
          vi.stubEnv(`LC_CONFIG_${name}`, undefined);
        }
        vi.stubEnv('LITELLM_API_KEY', apiKey);
        setConfigValue(db, 'default_provider', 'litellm');
        setConfigValue(db, 'default_model', 'proxy-alias');
        setConfigValue(db, 'litellm_base_url', `http://127.0.0.1:${address.port}/v1`);
        setConfigValue(db, 'global_budget_usd', '100');
        workspace.createCaseRecord(db, {
          id: 'proxy-case',
          procedure_type: 'civil',
          role: 'attore',
          proceeding_start_date: '2024-01-15',
        });
        workspace.uploadDocument(db, 'proxy-case', {
          filename: 'claim.txt',
          data: Buffer.from('Il convenuto non ha pagato le fatture.'),
          side: 'attore',
          classification: 'claim',
        });
        await workspace.draftDossierLocally(db, 'proxy-case');
        workspace.finalizeCaseDossier(db, 'proxy-case');
        const run = createRunRecord(db, 'proxy-case', {
          procedureId: 'civil_ordinary',
          nRuns: 1,
          capUsd: 10,
        });
        const registry = new LaunchRegistry();
        const today = new Date().toISOString().slice(0, 10);
        const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, registry, {
          validThrough: today,
          maxInputTokens: 300_000,
        });
        expect(prepared.snapshot.run.provider).toMatchObject({
          provider: 'litellm',
          model: 'proxy-alias',
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
        });
        expect(prepared.pricingPolicy.version).toBe('proxy-estimate-v1');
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
        expect(sumRunningCaps(db)).toBe(0);
        launch = superviseStrictV2ConfiguredLaunch(registry, db, prepared, inputBound);
        expect(await launch.startup).toEqual({ status: 'accepted' });
        if (stop) {
          await requestObserved;
          launch.stop();
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(pendingResponse?.destroyed).toBe(false);
          expect(sumRunningCaps(db)).toBe(10);
          pendingResponse!.writeHead(200, { 'content-type': 'application/json' });
          pendingResponse!.end(
            JSON.stringify({
              model: 'proxy-alias',
              choices: [
                { finish_reason: 'stop', message: { role: 'assistant', content: 'Local answer' } },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
          );
        }
        const outcome = await launch.done;
        expect(requests.length).toBeGreaterThan(0);
        for (const request of requests) {
          expect(request.url).toBe('/v1/chat/completions');
          expect(request.authorization).toBe(apiKey ? `Bearer ${apiKey}` : undefined);
          expect(JSON.parse(request.body)).toMatchObject({ model: 'proxy-alias' });
          expect(JSON.parse(request.body).stream).not.toBe(true);
        }
        const scope = prepared.snapshot.run.provider.credentialScope;
        expect(registry.has(run.id)).toBe(false);
        const receipts = db
          .prepare('SELECT phase FROM strict_v2_call_receipts WHERE root_id = ? ORDER BY rowid')
          .pluck()
          .all(run.id);
        expect(receipts.filter((phase) => phase === 'dispatch')).toHaveLength(requests.length);
        if (ambiguous) {
          expect(outcome).toEqual({ status: 'reservation_retained', reason: 'child_failed' });
          expect(requests).toHaveLength(1);
          expect(receipts).toEqual(['dispatch', 'failure']);
          expect(sumRunningCaps(db)).toBe(10);
          expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(run.id)).toBe(
            'running',
          );
          expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
            0,
          );
        } else if (stop) {
          expect(outcome).toMatchObject({ status: 'settled', workerStatus: 'stopped' });
          // A stop the user asked for carries no reason; only an unpriced stop does.
          expect(
            db.prepare('SELECT status, error_message FROM runs WHERE id = ?').get(run.id),
          ).toEqual({ status: 'stopped', error_message: null });
          expect(requests).toHaveLength(1);
          expect(receipts).toEqual(['dispatch', 'success']);
          expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(1);
          expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(1);
          expect(sumRunningCaps(db)).toBe(0);
        } else {
          expect(outcome).toMatchObject({ status: 'settled', workerStatus: 'completed' });
          if (outcome.status !== 'settled') throw new Error('Missing settlement');
          expect(
            db
              .prepare('SELECT state FROM strict_v2_attempts WHERE root_id = ?')
              .pluck()
              .get(run.id),
          ).toBe('drained');
          expect(outcome.spendUsd).toBeGreaterThan(0);
          expect(receipts.filter((phase) => phase === 'success')).toHaveLength(requests.length);
          expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(
            requests.length,
          );
          expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(
            requests.length,
          );
          expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
          const checkpoint = db
            .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints WHERE root_id = ?')
            .pluck()
            .get(run.id) as Buffer;
          expect(JSON.parse(checkpoint.toString())).toMatchObject({
            terminal: { status: 'completed' },
          });
          expect(sumRunningCaps(db)).toBe(0);
          expect(
            readVerifiedStrictV2FinalSettlement(
              db,
              run.id,
              generations,
              verifyStrictV2FinalSettlement,
              scope,
            ),
          ).toMatchObject({ status: 'completed', spendUsd: outcome.spendUsd });
        }
      } finally {
        if (launch) {
          launch.stop();
          await launch.done;
        }
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        closeDb();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    60000,
  );
});
