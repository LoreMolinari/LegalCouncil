import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
const lease = { rootId: 'root', epoch: 1 };
const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function adapter(db: Database.Database) {
  return createStrictV2WorkerStore(
    {
      db,
      generation: 1,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
      requireDispatchBound: true,
    },
    binding,
    owner,
  );
}

describe('strict worker durable cap refusal recovery', () => {
  it('finishes a persisted refusal after a crash without binding or dispatching', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-cap-recovery-'));
    const path = join(directory, 'history.sqlite');
    const { db, input } = strictV2InitialFixture(path);
    let reopened: Database.Database | undefined;
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const first = adapter(db);
      const body = '{}';
      const callPrepared = vi.fn();
      const result = await runStrictWorker({
        ...first,
        owner,
        lease,
        boundedDispatch: { tokensPerByte: 1, framingTokens: 0 },
        writes: {
          ...first.writes,
          finishChild: () => {
            throw new Error('simulated crash after refusal');
          },
        },
        trusted: {
          validate: () => true,
          bind: () => ({
            prepare: () =>
              Object.freeze({
                body,
                bodySha256: createHash('sha256').update(body).digest('hex'),
                requestBytes: Buffer.byteLength(body),
                costUpperBoundUsd: 2.01,
              }),
            callPrepared,
            drain: async () => {},
          }),
        },
      });
      expect(result.status).toBe('uncertain');
      expect(first.store.load('root')).toMatchObject({
        capRefused: true,
        recordedSpendUsd: 0,
        children: [{ revision: 3, terminal: null }],
      });
      db.close();

      reopened = new Database(path);
      prepareStrictV2Writer(reopened);
      const recovered = adapter(reopened);
      const bind = vi.fn(() => {
        throw new Error('transport must not bind');
      });
      const options = {
        ...recovered,
        owner,
        lease,
        trusted: { validate: () => true as const, bind },
      };
      expect((await runStrictWorker(options)).status).toBe('stopped_at_cap');
      expect((await runStrictWorker(options)).status).toBe('stopped_at_cap');
      expect(bind).not.toHaveBeenCalled();
      expect(callPrepared).not.toHaveBeenCalled();
      expect(recovered.store.load('root')).toMatchObject({
        capRefused: true,
        children: [{ revision: 4, terminal: { status: 'stopped_at_cap' } }],
      });
      expect(reopened.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(
        0,
      );
      expect(reopened.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(reopened.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
        'running',
      );
    } finally {
      if (db.open) db.close();
      reopened?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects unvalidated refusal evidence before terminalizing', async () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const { store, writes } = adapter(db);
      const finishChild = vi.fn(writes.finishChild);
      const bind = vi.fn();
      const result = await runStrictWorker({
        store: {
          ...store,
          load: (rootId) => {
            const view = store.load(rootId);
            return view && { ...view, capRefused: true };
          },
        },
        writes: { ...writes, finishChild },
        owner,
        lease,
        trusted: {
          validate: () => {
            throw new Error('invalid history');
          },
          bind,
        },
      });
      expect(result).toEqual({
        status: 'error',
        reason: 'Snapshot or checkpoint validation failed',
      });
      expect(finishChild).not.toHaveBeenCalled();
      expect(bind).not.toHaveBeenCalled();
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });
});
