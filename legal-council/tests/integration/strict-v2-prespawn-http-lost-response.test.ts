import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRouteTable, matchRoute } from '../../src/api/routes.js';
import { createApiServer } from '../../src/api/server.js';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { findStrictV2Decision, type StrictV2Decision } from '../../src/db/strict-v2-decisions.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { bridgeStrictV2MockPrespawn } from '../../src/services/strict-v2-prespawn-bridge.js';
import { prepareStrictV2MockResumePreview } from '../../src/services/strict-v2-resume-preview.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

describe('offline pre-spawn lost HTTP response', () => {
  it('replays one durable admission and binding without exposing its capability', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-http-retry-'));
    const path = join(directory, 'history.sqlite');
    const previousProvider = process.env.LC_CONFIG_DEFAULT_PROVIDER;
    const previousBudget = process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
    delete process.env.LC_CONFIG_DEFAULT_PROVIDER;
    delete process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
    const registry = new LaunchRegistry();
    let db: Database.Database | undefined;
    let api: ReturnType<typeof createApiServer> | undefined;
    try {
      const fixture = strictV2InitialFixture(path);
      db = fixture.db;
      const { input } = fixture;
      const procedure = structuredClone(findProcedure('civil_ordinary'));
      input.snapshot.run.root.procedure_id = procedure.id;
      input.snapshot.run.root.procedure_version = procedure.version;
      input.snapshot.run.children[0].procedure_id = procedure.id;
      input.snapshot.run.children[0].procedure_version = procedure.version;
      input.snapshot.run.procedure = procedure;
      Object.assign(input.snapshot.run.provider, {
        provider: 'mock',
        model: 'mock',
        baseUrl: '',
        credentialScope: '',
      });
      input.snapshot.pricing.inputUsdPerMillion = 0;
      input.snapshot.pricing.outputUsdPerMillion = 0;
      input.snapshot.run.pricing = { ...input.snapshot.pricing };
      const machine = createMachineState(procedure, input.snapshot.run.root.profile, []);
      machine.status = 'running';
      input.checkpoints[0].machine = save(machine, 0);
      db.prepare(
        "UPDATE runs SET procedure_id = ?, procedure_version = ? WHERE id IN ('root', 'child')",
      ).run(procedure.id, String(procedure.version));
      setAppState(db, 'config.default_provider', 'mock');
      setAppState(db, 'config.global_budget_usd', '50');
      strictV2Write(db, () => createStrictV2InitialHistory(db!, input));
      strictV2Write(db, () => {
        const base = {
          rootId: 'root',
          generation: 1,
          workerPid: process.pid,
          processIdentity: 'test-process',
          handshakeNonceId: 'nonce',
          createdAt: 'later',
        };
        appendStrictV2Event(
          db!,
          { ...base, operationId: 'drain', kind: 'drain', arguments: { state: 'drained' } },
          null,
        );
        appendStrictV2Event(
          db!,
          { ...base, operationId: 'error', kind: 'error', arguments: {} },
          null,
        );
        db!.exec(
          "UPDATE strict_v2_attempts SET state = 'draining' WHERE root_id = 'root'; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later' WHERE root_id = 'root'; UPDATE runs SET status = 'errored' WHERE id = 'root'",
        );
      });

      const approval: StrictV2Decision['approval'] = {
        version: 2,
        rootId: 'root',
        requestId: 'lost-http-response',
        previewToken: prepareStrictV2MockResumePreview(db, 'root').previewToken,
        approvedCapUsd: 2,
        confirmCost: true,
        acknowledgeUncertainCharges: true,
      };
      const requestBody = JSON.stringify(approval);
      const token = 'a'.repeat(64);
      let firstResult: ReturnType<typeof bridgeStrictV2MockPrespawn> | undefined;
      let firstDone: Promise<unknown> | undefined;
      let calls = 0;
      const routePath = '/test-only/mock-prespawn';
      const routes = createRouteTable([
        {
          method: 'POST',
          path: routePath,
          handler: async (ctx) => {
            const body = await ctx.readBody();
            const result = bridgeStrictV2MockPrespawn(
              ctx.db,
              ctx.registry,
              body as unknown as StrictV2Decision['approval'],
            );
            calls += 1;
            if (calls === 1) {
              firstResult = result;
              firstDone = ctx.registry.get('root')?.done;
              ctx.req.socket.destroy();
            }
            return { status: 200, body: result };
          },
        },
      ]);
      expect(matchRoute(createRouteTable(), 'POST', `/api/v1${routePath}`).matched).toBeUndefined();
      api = createApiServer({ db, token, launchRegistry: registry, routes, logger: () => {} });
      const url = `${(await api.listen(0, '127.0.0.1')).url}/api/v1${routePath}`;
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const lostResponse = new Promise<void>((resolve, reject) => {
        const outgoing = request(url, { method: 'POST', headers }, (response) => {
          response.resume();
          reject(new Error(`Unexpected response: ${response.statusCode}`));
        });
        outgoing.once('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'ECONNRESET') resolve();
          else reject(error);
        });
        outgoing.end(requestBody);
      });
      await lostResponse;
      expect(firstResult).toMatchObject({
        replayed: false,
        receipt: { approval, decision: 'accepted', generation: 2 },
      });
      expect(firstDone).toBeDefined();

      const retry = await fetch(url, { method: 'POST', headers, body: requestBody });
      expect(retry.status).toBe(200);
      expect(retry.headers.get('cache-control')).toBe('no-store');
      const retryText = await retry.text();
      const retryResult = JSON.parse(retryText);
      expect(retryResult).toEqual({ replayed: true, receipt: firstResult!.receipt });
      expect(Object.keys(firstResult!).sort()).toEqual(['receipt', 'replayed']);
      expect(Object.keys(retryResult).sort()).toEqual(['receipt', 'replayed']);
      expect(retryText).not.toMatch(/capability|handshake|processIdentity|workerPid/i);
      expect(calls).toBe(2);

      await firstDone;
      expect(registry.has('root')).toBe(false);
      const observer = new Database(path, { readonly: true, fileMustExist: true });
      try {
        expect(findStrictV2Decision(observer, 'root', approval.requestId)).toEqual(
          firstResult!.receipt,
        );
        expect(
          observer
            .prepare("SELECT count(*) FROM strict_v2_resume_decisions WHERE root_id = 'root'")
            .pluck()
            .get(),
        ).toBe(1);
        expect(
          observer
            .prepare("SELECT count(*) FROM strict_v2_accepted_provenance WHERE root_id = 'root'")
            .pluck()
            .get(),
        ).toBe(1);
        expect(
          observer
            .prepare("SELECT count(*) FROM strict_v2_attempts WHERE root_id = 'root'")
            .pluck()
            .get(),
        ).toBe(2);
        expect(
          observer
            .prepare("SELECT count(*) FROM strict_v2_spawn_capabilities WHERE root_id = 'root'")
            .pluck()
            .get(),
        ).toBe(1);
        const binding = observer
          .prepare(
            "SELECT worker_pid, process_identity FROM strict_v2_spawn_capability_bindings WHERE root_id = 'root' AND generation = 2",
          )
          .get() as { worker_pid: number; process_identity: string } | undefined;
        expect(binding).toBeDefined();
        expect(binding!.worker_pid).not.toBe(process.pid);
        expect(
          observer
            .prepare(
              "SELECT count(*) FROM strict_v2_spawn_capability_bindings WHERE root_id = 'root'",
            )
            .pluck()
            .get(),
        ).toBe(1);
        expect(
          observer
            .prepare(
              "SELECT worker_pid, process_identity, state FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
            )
            .get(),
        ).toEqual({ ...binding, state: 'drained' });
        expect(
          observer
            .prepare(
              "SELECT count(*) FROM strict_v2_call_receipts WHERE root_id = 'root' AND generation = 2 AND phase = 'dispatch'",
            )
            .pluck()
            .get(),
        ).toBeGreaterThan(0);
        expect(sumRunningCaps(observer)).toBe(0);
        const capabilityHash = observer
          .prepare(
            "SELECT capability_sha256 FROM strict_v2_spawn_capabilities WHERE root_id = 'root' AND generation = 2",
          )
          .pluck()
          .get() as string;
        expect(retryText).not.toContain(capabilityHash);
        expect(retryText).not.toContain(binding!.process_identity);
      } finally {
        observer.close();
      }

      const laterRetry = await fetch(url, { method: 'POST', headers, body: requestBody });
      expect(laterRetry.status).toBe(200);
      expect(await laterRetry.json()).toEqual(retryResult);
      expect(calls).toBe(3);
    } finally {
      await registry.stopAll();
      await api?.close();
      db?.close();
      if (previousProvider === undefined) delete process.env.LC_CONFIG_DEFAULT_PROVIDER;
      else process.env.LC_CONFIG_DEFAULT_PROVIDER = previousProvider;
      if (previousBudget === undefined) delete process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
      else process.env.LC_CONFIG_GLOBAL_BUDGET_USD = previousBudget;
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20000);
});
