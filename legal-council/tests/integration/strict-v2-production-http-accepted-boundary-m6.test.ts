import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApiServer } from '../../src/api/server.js';
import { setAppState } from '../../src/db/app-state.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { findStrictV2Decision } from '../../src/db/strict-v2-decisions.js';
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

async function waitFor(predicate: () => boolean, done: Promise<unknown>): Promise<void> {
  const deadline = Date.now() + 20000;
  let finished = false;
  void done.then(
    () => (finished = true),
    () => (finished = true),
  );
  while (!predicate()) {
    if (finished || Date.now() > deadline) throw new Error('Child did not reach the live barrier');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('production HTTP accepted resume boundary', () => {
  it('does not expose resume routes for a live and drained accepted child', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-production-http-accepted-'));
    const gate = join(directory, 'gate');
    const previous = {
      provider: process.env.LC_CONFIG_DEFAULT_PROVIDER,
      budget: process.env.LC_CONFIG_GLOBAL_BUDGET_USD,
      gate: process.env.LC_MOCK_TEST_GATE,
      failAt: process.env.LC_MOCK_FAIL_AT,
      interrupt: process.env.LC_MOCK_INTERRUPT_AFTER_TURN,
    };
    delete process.env.LC_CONFIG_DEFAULT_PROVIDER;
    delete process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
    delete process.env.LC_MOCK_FAIL_AT;
    delete process.env.LC_MOCK_INTERRUPT_AFTER_TURN;
    process.env.LC_MOCK_TEST_GATE = gate;
    const registry = new LaunchRegistry();
    const { db, input } = strictV2InitialFixture(join(directory, 'history.sqlite'));
    const api = createApiServer({
      db,
      token: 'a'.repeat(64),
      launchRegistry: registry,
      logger: () => {},
    });
    try {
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
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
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
          db,
          { ...base, operationId: 'drain', kind: 'drain', arguments: { state: 'drained' } },
          null,
        );
        appendStrictV2Event(
          db,
          { ...base, operationId: 'error', kind: 'error', arguments: {} },
          null,
        );
        db.exec(
          "UPDATE strict_v2_attempts SET state = 'draining' WHERE root_id = 'root'; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later' WHERE root_id = 'root'; UPDATE runs SET status = 'errored' WHERE id = 'root'",
        );
      });

      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'production-http-accepted',
        previewToken: prepareStrictV2MockResumePreview(db, 'root').previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const accepted = bridgeStrictV2MockPrespawn(db, registry, approval);
      expect(accepted).toMatchObject({
        replayed: false,
        receipt: { approval, decision: 'accepted', generation: 2 },
      });
      const done = registry.get('root')?.done;
      expect(done).toBeDefined();
      await waitFor(
        () =>
          Number(
            db
              .prepare(
                "SELECT count(*) FROM strict_v2_call_receipts WHERE root_id = 'root' AND generation = 2 AND phase = 'dispatch'",
              )
              .pluck()
              .get(),
          ) > 0,
        done!,
      );
      const attempt = db
        .prepare(
          "SELECT generation, worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
        )
        .get() as { worker_pid: number; state: string };
      expect(attempt).toMatchObject({ generation: 2, state: 'active' });
      expect(attempt.worker_pid).not.toBe(process.pid);
      const base = `${(await api.listen(0, '127.0.0.1')).url}/api/v1/runs/root`;
      const headers = {
        Authorization: `Bearer ${'a'.repeat(64)}`,
        'Content-Type': 'application/json',
      };
      const body = JSON.stringify({
        protocol_version: 1,
        run_id: 'root',
        request_id: approval.requestId,
        preview_token: approval.previewToken,
        approved_cap_usd: approval.approvedCapUsd,
        confirm_cost: true,
        acknowledge_uncertain_charges: true,
      });

      await new Promise<void>((resolve, reject) => {
        const outgoing = request(`${base}/resume`, { method: 'POST', headers }, (response) => {
          response.destroy();
          resolve();
        });
        outgoing.once('error', reject);
        outgoing.end(body);
      });
      const assertUnavailable = async () => {
        const retry = await fetch(`${base}/resume`, { method: 'POST', headers, body });
        expect(retry.status).toBe(404);
        const lookup = await fetch(`${base}/resume-requests/${approval.requestId}`, { headers });
        expect(lookup.status).toBe(404);
        expect(findStrictV2Decision(db, 'root', approval.requestId)).toEqual(accepted.receipt);
        expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
        expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(1);
        expect(db.prepare('SELECT count(*) FROM strict_v2_spawn_capabilities').pluck().get()).toBe(
          1,
        );
        expect(
          db.prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings').pluck().get(),
        ).toBe(1);
      };
      await assertUnavailable();
      expect(
        db
          .prepare(
            "SELECT generation, worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
          )
          .get(),
      ).toEqual(attempt);

      writeFileSync(gate, 'release');
      await done;
      expect(registry.has('root')).toBe(false);
      expect(
        db
          .prepare("SELECT state FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2")
          .pluck()
          .get(),
      ).toBe('drained');
      await assertUnavailable();
    } finally {
      writeFileSync(gate, 'release');
      await registry.stopAll();
      await api.close();
      db.close();
      for (const [key, value] of Object.entries({
        LC_CONFIG_DEFAULT_PROVIDER: previous.provider,
        LC_CONFIG_GLOBAL_BUDGET_USD: previous.budget,
        LC_MOCK_TEST_GATE: previous.gate,
        LC_MOCK_FAIL_AT: previous.failAt,
        LC_MOCK_INTERRUPT_AFTER_TURN: previous.interrupt,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  }, 45000);
});
