import { describe, expect, it } from 'vitest';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { adaptStrictV2RawHistory } from '../../src/db/strict-v2-adapter.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';

describe('strict v2 initial history', () => {
  it('publishes a replayable initial baseline and launch evidence together', () => {
    const { db, input } = strictV2InitialFixture();
    try {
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
      const history = adaptStrictV2RawHistory(db, 'root');
      expect(
        validateStrictV2History(history, {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope: 'account:1',
        }).ok,
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('replays a visible costed actor from actual worker publications', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const history = adaptStrictV2RawHistory(db, 'root');
      expect(history.calls).toHaveLength(1);
      expect(history.costs).toHaveLength(1);
      expect(history.transcripts).toHaveLength(1);
      expect(
        validateStrictV2History(history, {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope: 'account:1',
        }).ok,
      ).toBe(true);
      db.prepare("UPDATE cost_events SET cost_usd = 0 WHERE id = 'call'").run();
      expect(
        validateStrictV2History(adaptStrictV2RawHistory(db, 'root'), {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope: 'account:1',
        }).ok,
      ).toBe(false);
    } finally {
      db.close();
    }
  });

  it('rolls back all evidence if initial publication fails even when caught by its caller', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      db.exec(
        "CREATE TRIGGER fail_launch BEFORE INSERT ON strict_v2_journal BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
      );
      strictV2Write(db, () => {
        expect(() => createStrictV2InitialHistory(db, input)).toThrow('injected failure');
      });
      for (const table of [
        'strict_v2_roots',
        'strict_v2_attempts',
        'strict_v2_checkpoints',
        'strict_v2_journal',
        'strict_v2_operation_receipts',
      ]) {
        expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
      }
    } finally {
      db.close();
    }
  });
});
