import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { settleStrictV2Root } from '../../src/db/strict-v2-root-settlement.js';
import { createStrictV2WorkerReadStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { bindStrictMockTransport } from '../../src/engine/strict-mock-transport.js';
import {
  validateStrictV2ActiveHistory,
  validateStrictV2TerminalHistory,
} from '../../src/engine/strict-validator-v2.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { bootstrapValidatedStrictV2Launch } from '../../src/services/strict-v2-bootstrap.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: '',
};

describe('experimental strict mock worker with SQLite', () => {
  it('persists frozen mock execution, caller-confirmed fenced drain, and replayable evidence', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-v2-mock-sqlite-'));
    const path = join(directory, 'history.sqlite');
    const { db, input: initial } = strictV2InitialFixture(path);
    let reopened: Database.Database | undefined;
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    try {
      const snapshot = structuredClone(initial.snapshot);
      Object.assign(snapshot.run.provider, {
        provider: 'mock',
        baseUrl: '',
        model: 'mock',
        credentialScope: '',
        extraBody: {},
      });
      snapshot.pricing = { version: 'token-v1', inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
      snapshot.run.pricing = { ...snapshot.pricing };
      snapshot.run.children[0] = { ...snapshot.run.root, id: 'root-1' };
      const machine = createMachineState(
        snapshot.run.procedure,
        snapshot.run.root.profile,
        snapshot.run.root.axes,
      );
      machine.status = 'running';
      const checkpoints = [
        {
          version: 1 as const,
          childId: 'root-1',
          revision: 1,
          machine: save(machine, 0),
          openTurn: null,
          terminal: null,
        },
      ];
      db.exec("DELETE FROM runs WHERE id = 'child'; DELETE FROM runs WHERE id = 'root'");
      const root = snapshot.run.root;
      db.prepare(
        `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
          profile_json, cost_estimate_usd, cost_cap_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        root.id,
        root.case_id,
        root.procedure_id,
        String(root.procedure_version),
        root.n_runs,
        canonicalJson(root.axes),
        canonicalJson(root.profile),
        root.cost_estimate_usd,
        root.cost_cap_usd,
      );
      db.prepare(
        'INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized) VALUES (?, ?, ?, ?, ?, 1)',
      ).run(
        snapshot.run.dossier.id,
        snapshot.run.dossier.case_id,
        snapshot.run.dossier.facts,
        snapshot.run.dossier.issues,
        snapshot.run.dossier.timeline,
      );
      const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
      const lease = { rootId: 'root', epoch: 1 };
      bootstrapValidatedStrictV2Launch(db, { snapshot, checkpoints, owner }, () => 2);
      snapshot.run.provider.model = 'changed-after-bootstrap';
      snapshot.pricing.inputUsdPerMillion = 99;

      const store = createStrictV2WorkerReadStore(db, binding);
      const writes = strictV2WorkerWrites({
        db,
        generation: 1,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
      });
      let calls = 0;
      let drains = 0;
      let validations = 0;
      let committed = 0;
      const result = await runStrictWorker({
        owner,
        lease,
        store,
        writes,
        trusted: {
          validate: (view) => {
            expect(Object.isFrozen(view.snapshot)).toBe(true);
            expect(Object.isFrozen(view.snapshot.provider)).toBe(true);
            expect(view.snapshot.provider.model).toBe('mock');
            const validation = validateStrictV2ActiveHistory(
              adaptVerifiedStrictV2History(db, 'root'),
              binding,
            );
            expect(validation).toMatchObject({ ok: true, spendUsd: 0 });
            validations++;
            return true;
          },
          bind: (frozen) => {
            expect(Object.isFrozen(frozen.provider)).toBe(true);
            expect(frozen.provider.model).toBe('mock');
            expect(frozen.pricing.inputUsdPerMillion).toBe(0);
            const transport = bindStrictMockTransport(frozen);
            return {
              callOnce: async (params) => {
                calls++;
                expect(
                  db
                    .prepare(
                      "SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'dispatch'",
                    )
                    .pluck()
                    .get(),
                ).toBe(1);
                return transport.callOnce(params);
              },
              drain: async () => {
                await transport.drain();
                drains++;
              },
            };
          },
        },
        onActorCommitted: ({ cost, transcript }) => {
          expect(drains).toBe(1);
          expect(cost).toMatchObject({
            provider: 'mock',
            model: 'mock',
            costUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
          });
          expect(transcript?.content).toContain('Atto simulato: plea');
          committed++;
        },
      });
      expect(result.status).toBe('completed');
      expect({ validations, calls, drains, committed }).toEqual({
        validations: 1,
        calls: 1,
        drains: 1,
        committed: 1,
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(store.load('root')).toMatchObject({
        snapshot: { provider: { provider: 'mock', model: 'mock' } },
        recordedSpendUsd: 0,
        children: [{ terminal: { status: 'completed' } }],
      });
      const drain = {
        rootId: 'root',
        generation: 1,
        workerPid: owner.pid,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
        transportDrained: true as const,
      };
      expect(() => publishStrictV2Drain(db, { ...drain, handshakeNonceId: 'wrong' })).toThrow();
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
      publishStrictV2Drain(db, drain);
      expect(() => publishStrictV2Drain(db, drain)).toThrow();
      expect(() => writes.verifyLease(owner, lease)).toThrow();
      expect(sumRunningCaps(db)).toBe(2);
      expect(() => settleStrictV2Root(db, 'root')).toThrow(/unsupported.*reservation retained/);
      db.close();

      reopened = new Database(path);
      prepareStrictV2Writer(reopened);
      expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(reopened.pragma('foreign_key_check')).toEqual([]);
      expect(reopened.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe(
        'drained',
      );
      expect(
        reopened
          .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision')
          .pluck()
          .all(),
      ).toEqual([
        'launch',
        'open',
        'call_dispatch',
        'call_success',
        'checkpoint',
        'finish',
        'drain',
      ]);
      expect(
        reopened.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
      ).toEqual(['dispatch', 'success']);
      expect(
        reopened
          .prepare('SELECT provider, model, cost_usd, input_tokens, output_tokens FROM cost_events')
          .get(),
      ).toEqual({
        provider: 'mock',
        model: 'mock',
        cost_usd: 0,
        input_tokens: 0,
        output_tokens: 0,
      });
      expect(reopened.prepare('SELECT content FROM transcripts').pluck().get()).toContain(
        'Atto simulato: plea',
      );
      expect(reopened.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(sumRunningCaps(reopened)).toBe(2);
      expect(
        validateStrictV2TerminalHistory(adaptVerifiedStrictV2History(reopened, 'root'), binding),
      ).toMatchObject({ ok: true, spendUsd: 0 });
    } finally {
      fetch.mockRestore();
      reopened?.close();
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
