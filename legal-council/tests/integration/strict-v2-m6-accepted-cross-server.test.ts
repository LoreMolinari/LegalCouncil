import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../../src/api/server.js';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { bridgeStrictV2MockPrespawn } from '../../src/services/strict-v2-prespawn-bridge.js';
import * as prespawnProcess from '../../src/services/strict-v2-prespawn-process.js';
import { prepareStrictV2MockResumePreview } from '../../src/services/strict-v2-resume-preview.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

describe('M6 accepted response across server ownership', () => {
  it('does not expose experimental resume admission through a separate API registry', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-m6-cross-server-'));
    const path = join(directory, 'history.sqlite');
    const environment = [
      'LC_CONFIG_DEFAULT_PROVIDER',
      'LC_CONFIG_GLOBAL_BUDGET_USD',
      'LC_MOCK_TEST_GATE',
      'LC_MOCK_FAIL_AT',
      'LC_MOCK_INTERRUPT_AFTER_TURN',
    ] as const;
    const previous = Object.fromEntries(environment.map((key) => [key, process.env[key]]));
    for (const key of environment) delete process.env[key];
    const ownerRegistry = new LaunchRegistry();
    const observerRegistry = new LaunchRegistry();
    const { db, input } = strictV2InitialFixture(path);
    const observer = new Database(path, { fileMustExist: true });
    const api = createApiServer({
      db: observer,
      token: 'a'.repeat(64),
      launchRegistry: observerRegistry,
      logger: () => {},
    });
    const spawn = vi.spyOn(prespawnProcess, 'spawnStrictV2PrespawnProcess');
    let pausedPid: number | undefined;
    try {
      const procedure = structuredClone(findProcedure('civil_ordinary'));
      for (const run of [input.snapshot.run.root, input.snapshot.run.children[0]]) {
        run.procedure_id = procedure.id;
        run.procedure_version = procedure.version;
      }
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
      strictV2Write(db, () => {
        createStrictV2InitialHistory(db, input);
        const event = {
          rootId: 'root',
          generation: 1,
          workerPid: process.pid,
          processIdentity: 'test-process',
          handshakeNonceId: 'nonce',
          createdAt: 'later',
        };
        appendStrictV2Event(
          db,
          { ...event, operationId: 'drain', kind: 'drain', arguments: { state: 'drained' } },
          null,
        );
        appendStrictV2Event(
          db,
          { ...event, operationId: 'error', kind: 'error', arguments: {} },
          null,
        );
        db.exec(
          "UPDATE strict_v2_attempts SET state = 'draining' WHERE root_id = 'root'; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later' WHERE root_id = 'root'; UPDATE runs SET status = 'errored' WHERE id = 'root'",
        );
      });
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'cross-server-accepted',
        previewToken: prepareStrictV2MockResumePreview(db, 'root').previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      expect(bridgeStrictV2MockPrespawn(db, ownerRegistry, approval)).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2 },
      });
      const done = ownerRegistry.get('root')!.done;
      let finished = false;
      void done.then(
        () => (finished = true),
        () => (finished = true),
      );
      const deadline = Date.now() + 20000;
      while (
        !db
          .prepare(
            "SELECT 1 FROM strict_v2_call_receipts WHERE root_id = 'root' AND generation = 2 AND phase = 'dispatch'",
          )
          .get()
      ) {
        if (finished || Date.now() > deadline) throw new Error('Child did not reach dispatch');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // Pause the worker so that it records nothing between the two sets of reads.
      const workerPid = db
        .prepare(
          "SELECT worker_pid FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
        )
        .pluck()
        .get() as number;
      process.kill(workerPid, 'SIGSTOP');
      pausedPid = workerPid;
      await new Promise((resolve) => setTimeout(resolve, 100));
      const before = {
        attempts: observer.prepare('SELECT * FROM strict_v2_attempts ORDER BY generation').all(),
        decisions: observer.prepare('SELECT * FROM strict_v2_resume_decisions').all(),
        capabilities: observer.prepare('SELECT * FROM strict_v2_spawn_capabilities').all(),
        bindings: observer.prepare('SELECT * FROM strict_v2_spawn_capability_bindings').all(),
        dispatches: observer
          .prepare("SELECT * FROM strict_v2_call_receipts WHERE phase = 'dispatch' ORDER BY rowid")
          .all(),
      };
      expect(before.attempts).toHaveLength(2);
      expect(before.bindings).toHaveLength(1);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(sumRunningCaps(observer)).toBe(2);
      expect(() => claimStrictV2Execution(observer, 'root')).toThrow();
      expect(observerRegistry.has('root')).toBe(false);

      const base = `${(await api.listen(0, '127.0.0.1')).url}/api/v1/runs/root`;
      const headers = {
        Authorization: `Bearer ${'a'.repeat(64)}`,
        'Content-Type': 'application/json',
      };
      const body = {
        protocol_version: 1,
        run_id: 'root',
        request_id: approval.requestId,
        preview_token: approval.previewToken,
        approved_cap_usd: approval.approvedCapUsd,
        confirm_cost: true,
        acknowledge_uncertain_charges: true,
      };
      await new Promise<void>((resolve, reject) => {
        const outgoing = request(`${base}/resume`, { method: 'POST', headers }, (response) => {
          response.destroy();
          resolve();
        });
        outgoing.once('error', reject);
        outgoing.end(JSON.stringify(body));
      });
      for (const terms of [body, { ...body, approved_cap_usd: 1 }]) {
        const response = await fetch(`${base}/resume`, {
          method: 'POST',
          headers,
          body: JSON.stringify(terms),
        });
        expect(response.status).toBe(404);
      }
      const lookup = await fetch(`${base}/resume-requests/${approval.requestId}`, { headers });
      expect(lookup.status).toBe(404);
      expect(observerRegistry.has('root')).toBe(false);
      expect(ownerRegistry.has('root')).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(() => claimStrictV2Execution(observer, 'root')).toThrow();
      expect(sumRunningCaps(observer)).toBe(2);
      expect(
        observer.prepare('SELECT * FROM strict_v2_attempts ORDER BY generation').all(),
      ).toEqual(before.attempts);
      expect(observer.prepare('SELECT * FROM strict_v2_resume_decisions').all()).toEqual(
        before.decisions,
      );
      expect(observer.prepare('SELECT * FROM strict_v2_spawn_capabilities').all()).toEqual(
        before.capabilities,
      );
      expect(observer.prepare('SELECT * FROM strict_v2_spawn_capability_bindings').all()).toEqual(
        before.bindings,
      );
      expect(
        observer
          .prepare("SELECT * FROM strict_v2_call_receipts WHERE phase = 'dispatch' ORDER BY rowid")
          .all(),
      ).toEqual(before.dispatches);
      process.kill(workerPid, 'SIGCONT');
      pausedPid = undefined;
      await done;
      expect(
        observer
          .prepare(
            "SELECT COUNT(*) FROM strict_v2_call_receipts WHERE phase = 'dispatch' AND generation = 2",
          )
          .pluck()
          .get(),
      ).toBeGreaterThan(1);
      const retry = await fetch(`${base}/resume`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      expect(retry.status).toBe(404);
      expect(observerRegistry.has('root')).toBe(false);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(observer.prepare('SELECT * FROM strict_v2_resume_decisions').all()).toEqual(
        before.decisions,
      );
      expect(observer.prepare('SELECT * FROM strict_v2_spawn_capabilities').all()).toEqual(
        before.capabilities,
      );
      expect(observer.prepare('SELECT * FROM strict_v2_spawn_capability_bindings').all()).toEqual(
        before.bindings,
      );
    } finally {
      if (pausedPid !== undefined) process.kill(pausedPid, 'SIGCONT');
      await ownerRegistry.stopAll();
      await api.close();
      observer.close();
      db.close();
      spawn.mockRestore();
      for (const key of environment) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      rmSync(directory, { recursive: true, force: true });
    }
  }, 45000);
});
