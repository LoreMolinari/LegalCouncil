import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { sumRunningCaps } from '../../src/db/runs.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { bindStrictMockTransport } from '../../src/engine/strict-mock-transport.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { save } from '../../src/engine/strict-worker-state.js';
import {
  adaptVerifiedStrictV2GenerationHistory,
  createStrictV2WorkerStore,
} from '../../src/services/strict-v2-experimental.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: '',
};

describe('experimental mock continuation after a clean fault', () => {
  it('drains generation one and continues generation two without replaying the committed call', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-mock-resume-'));
    const path = join(directory, 'history.db');
    const fixture = strictV2InitialFixture(path);
    let db = fixture.db;
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    try {
      const { input } = fixture;
      Object.assign(input.snapshot.run.provider, {
        provider: 'mock',
        baseUrl: '',
        model: 'mock',
        credentialScope: '',
      });
      input.snapshot.pricing = {
        version: 'token-v1',
        inputUsdPerMillion: 0,
        outputUsdPerMillion: 0,
      };
      input.snapshot.run.pricing = { ...input.snapshot.pricing };
      input.snapshot.run.procedure.phases[0].turns.push({
        actor: 'a',
        act: 'reply',
        when: 'true',
      });
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      input.checkpoints[0].machine = save(machine, 0);
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));

      const firstOwner = {
        pid: process.pid,
        processIdentity: 'test-process',
        handshakeId: 'nonce',
      };
      const first = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: firstOwner.processIdentity,
          handshakeNonceId: firstOwner.handshakeId,
        },
        binding,
        firstOwner,
      );
      const calls: string[] = [];
      let drains = 0;
      const trusted = {
        validate: () => {
          adaptVerifiedStrictV2GenerationHistory(db, 'root', binding);
          return true as const;
        },
        bind: (snapshot: Parameters<typeof bindStrictMockTransport>[0]) => {
          const transport = bindStrictMockTransport(snapshot);
          return {
            callOnce: async (params: Parameters<typeof transport.callOnce>[0]) => {
              calls.push(params.prompt);
              return transport.callOnce(params);
            },
            drain: async () => {
              await transport.drain();
              drains++;
            },
          };
        },
      };
      expect(
        await runStrictWorker({
          owner: firstOwner,
          lease: { rootId: 'root', epoch: 1 },
          ...first,
          trusted,
          interruptAfterCheckpoint: (checkpoint) => checkpoint.machine.turnsTaken === 1,
        }),
      ).toEqual({
        status: 'interrupted',
        reason: 'Interrupted at clean boundary',
      });
      expect({ calls: calls.length, drains }).toEqual({ calls: 1, drains: 1 });
      expect(first.store.load('root')?.children[0]).toMatchObject({
        openTurn: null,
        terminal: null,
        machine: { turnsTaken: 1 },
      });
      expect(sumRunningCaps(db)).toBe(2);
      publishStrictV2Drain(db, {
        rootId: 'root',
        generation: 1,
        workerPid: firstOwner.pid,
        processIdentity: firstOwner.processIdentity,
        handshakeNonceId: firstOwner.handshakeId,
        transportDrained: true,
      });
      expect(() => first.writes.verifyLease(firstOwner, { rootId: 'root', epoch: 1 })).toThrow();
      expect(sumRunningCaps(db)).toBe(2);

      db.close();
      db = new Database(path);
      prepareStrictV2Writer(db);
      const secondOwner = {
        pid: process.pid,
        processIdentity: 'second-owner',
        handshakeId: 'second-nonce',
      };
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect(() => first.writes.verifyLease(firstOwner, { rootId: 'root', epoch: 1 })).toThrow();
      // Synthetic evidence is test-only: real admission cannot atomically retain this reservation.
      strictV2Write(db, () => {
        const decidedAt = new Date().toISOString();
        const approval = {
          version: 2,
          rootId: 'root',
          requestId: 'mock-resume',
          previewToken: 'synthetic-test-token',
          approvedCapUsd: 2,
          confirmCost: true,
          acknowledgeUncertainCharges: true,
        };
        const errorEvent = {
          rootId: 'root',
          generation: 1,
          workerPid: firstOwner.pid,
          processIdentity: firstOwner.processIdentity,
          handshakeNonceId: firstOwner.handshakeId,
          operationId: 'synthetic-error',
          kind: 'error',
          arguments: {},
          child: null,
        };
        const revision = db
          .prepare("SELECT root_revision FROM strict_v2_roots WHERE root_id = 'root'")
          .pluck()
          .get() as number;
        const errorBytes = Buffer.from(canonicalJson(errorEvent));
        const errorHash = canonicalJsonSha256(errorEvent);
        db.prepare(
          `INSERT INTO strict_v2_journal
           (root_id, root_revision, protocol_version, operation_id, operation_type, generation,
            arguments_bytes, arguments_sha256, created_at) VALUES (?, ?, 2, ?, 'error', 1, ?, ?, ?)`,
        ).run('root', revision + 1, errorEvent.operationId, errorBytes, errorHash, decidedAt);
        db.prepare(
          `INSERT INTO strict_v2_operation_receipts
           (operation_id, root_id, generation, kind, arguments_bytes, arguments_sha256,
            result_bytes, result_sha256) VALUES (?, 'root', 1, 'error', ?, ?, ?, ?)`,
        ).run(
          errorEvent.operationId,
          errorBytes,
          errorHash,
          Buffer.from('null'),
          canonicalJsonSha256(null),
        );
        db.prepare("UPDATE strict_v2_roots SET root_revision = ? WHERE root_id = 'root'").run(
          revision + 1,
        );
        db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
        db.prepare(
          `INSERT INTO strict_v2_attempts
           (root_id, generation, worker_pid, process_identity, handshake_nonce_id, state, started_at)
           VALUES ('root', 2, ?, ?, ?, 'active', ?)`,
        ).run(process.pid, secondOwner.processIdentity, secondOwner.handshakeId, decidedAt);
        db.prepare("UPDATE strict_v2_roots SET active_generation = 2 WHERE root_id = 'root'").run();
        db.prepare("UPDATE runs SET status = 'running' WHERE id = 'root'").run();
        appendStrictV2Event(
          db,
          {
            rootId: 'root',
            generation: 2,
            workerPid: secondOwner.pid,
            processIdentity: secondOwner.processIdentity,
            handshakeNonceId: secondOwner.handshakeId,
            operationId: 'synthetic-resume',
            kind: 'resume',
            arguments: {
              requestId: approval.requestId,
              previewToken: approval.previewToken,
              approvedCapUsd: approval.approvedCapUsd,
            },
            createdAt: decidedAt,
          },
          null,
        );
        const receipt = {
          approval,
          decision: 'accepted',
          code: 'accepted',
          generation: 2,
          decidedAt,
        };
        db.prepare(
          `INSERT INTO strict_v2_resume_decisions
           (root_id, request_id, approval_bytes, approval_sha256, decision, code, receipt_bytes,
            receipt_sha256, generation, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          'root',
          approval.requestId,
          Buffer.from(canonicalJson(approval)),
          canonicalJsonSha256(approval),
          receipt.decision,
          receipt.code,
          Buffer.from(canonicalJson(receipt)),
          canonicalJsonSha256(receipt),
          receipt.generation,
          decidedAt,
        );
      });
      expect(sumRunningCaps(db)).toBe(2);
      const second = createStrictV2WorkerStore(
        {
          db,
          generation: 2,
          processIdentity: secondOwner.processIdentity,
          handshakeNonceId: secondOwner.handshakeId,
        },
        binding,
        secondOwner,
      );
      expect(
        (
          await runStrictWorker({
            owner: secondOwner,
            lease: { rootId: 'root', epoch: 2 },
            ...second,
            trusted,
          })
        ).status,
      ).toBe('completed');
      expect({ calls: calls.length, drains }).toEqual({ calls: 2, drains: 2 });
      expect(db.prepare('SELECT content FROM transcripts ORDER BY rowid').pluck().all()).toEqual([
        expect.stringContaining('Atto simulato: plea'),
        expect.stringContaining('Atto simulato: reply'),
      ]);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(2);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(
        db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
      ).toEqual([
        { generation: 1, state: 'drained' },
        { generation: 2, state: 'active' },
      ]);
      expect(
        db.prepare('SELECT generation, phase FROM strict_v2_call_receipts ORDER BY rowid').all(),
      ).toEqual([
        { generation: 1, phase: 'dispatch' },
        { generation: 1, phase: 'success' },
        { generation: 2, phase: 'dispatch' },
        { generation: 2, phase: 'success' },
      ]);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect(sumRunningCaps(db)).toBe(2);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
