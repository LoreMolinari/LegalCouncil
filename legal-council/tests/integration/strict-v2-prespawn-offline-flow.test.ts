import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { bridgeStrictV2MockPrespawn } from '../../src/services/strict-v2-prespawn-bridge.js';
import { admitStrictV2MockPrespawn } from '../../src/services/strict-v2-mock-prespawn-admission.js';
import { superviseStrictV2PrespawnOfflineMock } from '../../src/services/strict-v2-prespawn-supervisor.js';
import { trackStrictV2Prespawn } from '../../src/services/strict-v2-prespawn-tracking.js';
import { prepareStrictV2MockResumePreview } from '../../src/services/strict-v2-resume-preview.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

describe('file-backed offline pre-spawn flow', () => {
  it.each([
    'settle',
    'invalid-capability',
    'stopped',
    'lost-durable-binding',
    'bridge',
    'bridge-stop',
    'bridge-stop-abandon-failure',
  ])(
    '%s: admits once and retains the cap unless settlement is proven',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-offline-flow-'));
      const path = join(directory, 'history.sqlite');
      const previousProvider = process.env.LC_CONFIG_DEFAULT_PROVIDER;
      const previousBudget = process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
      delete process.env.LC_CONFIG_DEFAULT_PROVIDER;
      delete process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
      let db: Database.Database | undefined;
      let control: ReturnType<typeof superviseStrictV2PrespawnOfflineMock> | undefined;
      const registry = new LaunchRegistry();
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
        const approval = {
          version: 2,
          rootId: 'root',
          requestId: 'offline-request',
          previewToken: prepareStrictV2MockResumePreview(db, 'root').previewToken,
          approvedCapUsd: 2,
          confirmCost: true,
          acknowledgeUncertainCharges: true,
        } as const;
        if (mode === 'bridge' || mode.startsWith('bridge-stop')) {
          const admission = bridgeStrictV2MockPrespawn(db, registry, approval);
          expect(admission).toMatchObject({
            replayed: false,
            receipt: { decision: 'accepted', generation: 2 },
          });
          expect(Object.hasOwn(admission, 'capability')).toBe(false);
          const active = registry.get('root');
          expect(active).toBeDefined();
          if (mode.startsWith('bridge-stop')) {
            if (mode === 'bridge-stop-abandon-failure')
              db.exec(`CREATE TEMP TRIGGER reject_abandon BEFORE UPDATE OF state
                ON main.strict_v2_attempts WHEN NEW.state = 'abandoned'
                BEGIN SELECT RAISE(ABORT, 'injected abandonment failure'); END`);
            registry.stop('root');
            if (mode === 'bridge-stop-abandon-failure') {
              await new Promise<void>((resolve) => setImmediate(resolve));
              expect(registry.has('root')).toBe(true);
              expect(sumRunningCaps(db)).toBe(2);
              expect(
                db
                  .prepare(
                    "SELECT state, worker_pid FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
                  )
                  .get(),
              ).toEqual({ state: 'unbound', worker_pid: null });
              expect(
                db
                  .prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings')
                  .pluck()
                  .get(),
              ).toBe(0);
              expect(bridgeStrictV2MockPrespawn(db, registry, approval)).toEqual({
                replayed: true,
                receipt: admission.receipt,
              });
              expect(prepareStrictV2MockResumePreview(db, 'root').cleanBoundary).toBe(false);
              return;
            }
            await active!.done;
            expect(registry.has('root')).toBe(false);
            expect(sumRunningCaps(db)).toBe(2);
            expect(
              db
                .prepare(
                  "SELECT state, worker_pid FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
                )
                .get(),
            ).toEqual({ state: 'abandoned', worker_pid: null });
            expect(
              db.prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings').pluck().get(),
            ).toBe(0);
            expect(bridgeStrictV2MockPrespawn(db, registry, approval)).toEqual({
              replayed: true,
              receipt: admission.receipt,
            });
            const nextPreview = prepareStrictV2MockResumePreview(db, 'root');
            expect(nextPreview.cleanBoundary).toBe(true);
            const next = bridgeStrictV2MockPrespawn(db, registry, {
              ...approval,
              requestId: 'after-stopped-startup',
              previewToken: nextPreview.previewToken,
            });
            expect(next).toMatchObject({
              replayed: false,
              receipt: { decision: 'accepted', generation: 3 },
            });
            await registry.get('root')!.done;
            expect(sumRunningCaps(db)).toBe(0);
            return;
          }
          expect(bridgeStrictV2MockPrespawn(db, registry, approval)).toEqual({
            replayed: true,
            receipt: admission.receipt,
          });
          expect(() =>
            bridgeStrictV2MockPrespawn(db!, registry, { ...approval, approvedCapUsd: 3 }),
          ).toThrow(/conflict/);
          await active!.done;
          expect(registry.has('root')).toBe(false);
          expect(sumRunningCaps(db)).toBe(0);
          expect(
            db
              .prepare("SELECT count(*) FROM strict_v2_attempts WHERE root_id = 'root'")
              .pluck()
              .get(),
          ).toBe(2);
          expect(
            db
              .prepare(
                "SELECT count(*) FROM strict_v2_spawn_capability_bindings WHERE root_id = 'root'",
              )
              .pluck()
              .get(),
          ).toBe(1);
          expect(bridgeStrictV2MockPrespawn(db, registry, approval)).toEqual({
            replayed: true,
            receipt: admission.receipt,
          });
          return;
        }
        const admission = admitStrictV2MockPrespawn(db, approval);
        expect(admission).toMatchObject({
          replayed: false,
          receipt: { decision: 'accepted', generation: 2 },
          capability: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        if (admission.replayed || !admission.capability)
          throw new Error('Missing admission capability');

        const observer = new Database(path, { readonly: true, fileMustExist: true });
        try {
          expect(
            observer
              .prepare(
                "SELECT state, worker_pid FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
              )
              .get(),
          ).toEqual({ state: 'unbound', worker_pid: null });
          expect(
            observer
              .prepare(
                "SELECT count(*) FROM strict_v2_spawn_capabilities WHERE root_id = 'root' AND generation = 2",
              )
              .pluck()
              .get(),
          ).toBe(1);
        } finally {
          observer.close();
        }

        let spawnCount = 0;
        const startIfAdmitted = (result: ReturnType<typeof admitStrictV2MockPrespawn>) => {
          if (result.replayed || !result.capability) return undefined;
          spawnCount += 1;
          return trackStrictV2Prespawn(registry, 'root', () =>
            superviseStrictV2PrespawnOfflineMock(
              db!,
              { rootId: 'root', generation: 2 },
              result.capability!,
              10000,
            ),
          );
        };
        control =
          mode === 'invalid-capability'
            ? superviseStrictV2PrespawnOfflineMock(
                db,
                { rootId: 'root', generation: 2 },
                'cd'.repeat(32),
                10000,
              )
            : startIfAdmitted(admission);
        if (!control) throw new Error('Child not started');
        if (mode === 'invalid-capability') {
          await expect(control.ready).rejects.toThrow();
          expect(await control.done).toEqual({ status: 'reservation_retained' });
          expect(sumRunningCaps(db)).toBe(2);
          return;
        }
        const evidence = await control.ready;
        expect(evidence.pid).not.toBe(process.pid);
        if (mode !== 'invalid-capability') expect(registry.has('root')).toBe(true);
        if (mode === 'stopped') {
          registry.stop('root');
          registry.stop('root');
          expect(await control.done).toEqual({ status: 'settled', workerStatus: 'stopped' });
          expect(registry.has('root')).toBe(false);
          expect(sumRunningCaps(db)).toBe(0);
          return;
        }
        if (mode === 'lost-durable-binding') {
          db.exec(
            'DROP TRIGGER strict_v2_spawn_capability_binding_no_delete; DELETE FROM strict_v2_spawn_capability_bindings',
          );
          expect(await control.done).toEqual({ status: 'reservation_retained' });
          expect(sumRunningCaps(db)).toBe(2);
          return;
        }
        expect(await control.done).toEqual({ status: 'settled', workerStatus: 'completed' });
        expect(registry.has('root')).toBe(false);
        expect(
          db
            .prepare(
              "SELECT handshake_nonce_id FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
            )
            .pluck()
            .get(),
        ).not.toBe(evidence.handshakeId);
        expect(
          db
            .prepare(
              "SELECT worker_pid, process_identity, state FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
            )
            .get(),
        ).toEqual({
          worker_pid: evidence.pid,
          process_identity: evidence.processIdentity,
          state: 'drained',
        });
        expect(
          db
            .prepare(
              "SELECT worker_pid, process_identity FROM strict_v2_spawn_capability_bindings WHERE root_id = 'root' AND generation = 2",
            )
            .get(),
        ).toEqual({ worker_pid: evidence.pid, process_identity: evidence.processIdentity });
        expect(
          db
            .prepare(
              "SELECT count(*) FROM strict_v2_call_receipts WHERE generation = 2 AND phase = 'dispatch'",
            )
            .pluck()
            .get(),
        ).toBeGreaterThan(0);
        const checkpoint = db
          .prepare(
            "SELECT checkpoint_bytes FROM strict_v2_checkpoints WHERE root_id = 'root' AND child_id = 'child'",
          )
          .pluck()
          .get();
        expect(JSON.parse(Buffer.from(checkpoint as Buffer).toString())).toMatchObject({
          terminal: { status: 'completed' },
        });
        expect(sumRunningCaps(db)).toBe(0);

        const replay = admitStrictV2MockPrespawn(db, approval);
        expect(replay).toEqual({ replayed: true, receipt: admission.receipt });
        expect(startIfAdmitted(replay)).toBeUndefined();
        expect(spawnCount).toBe(1);
        expect(
          db
            .prepare("SELECT count(*) FROM strict_v2_attempts WHERE root_id = 'root'")
            .pluck()
            .get(),
        ).toBe(2);
        expect(
          db
            .prepare(
              "SELECT count(*) FROM strict_v2_spawn_capability_bindings WHERE root_id = 'root'",
            )
            .pluck()
            .get(),
        ).toBe(1);
      } finally {
        control?.stop();
        if (control) await control.done;
        db?.close();
        if (previousProvider === undefined) delete process.env.LC_CONFIG_DEFAULT_PROVIDER;
        else process.env.LC_CONFIG_DEFAULT_PROVIDER = previousProvider;
        if (previousBudget === undefined) delete process.env.LC_CONFIG_GLOBAL_BUDGET_USD;
        else process.env.LC_CONFIG_GLOBAL_BUDGET_USD = previousBudget;
        rmSync(directory, { recursive: true, force: true });
      }
    },
    20000,
  );
});
