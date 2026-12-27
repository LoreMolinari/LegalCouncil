import { describe, expect, it } from 'vitest';
import { recordStrictV2Call } from '../../src/db/strict-v2-calls.js';
import { recordStrictV2Decision } from '../../src/db/strict-v2-decisions.js';
import { appendStrictV2Event, type StrictV2Event } from '../../src/db/strict-v2-journal.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { strictV2Fixture } from './strict-v2-fixture.js';

function event(): StrictV2Event {
  return {
    rootId: 'root',
    generation: 1,
    workerPid: process.pid,
    processIdentity: 'identity',
    handshakeNonceId: 'nonce',
    operationId: 'op',
    kind: 'turn',
    arguments: {},
    createdAt: 'now',
  };
}

describe('strict v2 transaction ownership', () => {
  it('refuses primitives in caller-owned deferred and immediate transactions', () => {
    const db = strictV2Fixture();
    try {
      for (const begin of ['BEGIN', 'BEGIN IMMEDIATE']) {
        db.exec(begin);
        expect(() => appendStrictV2Event(db, event(), null)).toThrow(
          /strict immediate transaction/,
        );
        expect(() =>
          recordStrictV2Call(db, {
            callId: 'call',
            phase: 'dispatch',
            operationId: 'op',
            rootId: 'root',
            generation: 1,
            childId: 'child',
            turnOrdinal: 0,
            actorIndex: 0,
            receipt: {},
          }),
        ).toThrow(/strict immediate transaction/);
        expect(() =>
          recordStrictV2Decision(db, {
            approval: {
              version: 2,
              rootId: 'root',
              requestId: 'req',
              previewToken: 'token',
              approvedCapUsd: 10,
              confirmCost: true,
              acknowledgeUncertainCharges: true,
            },
            decision: 'rejected',
            code: 'stale',
            generation: null,
            decidedAt: 'now',
          }),
        ).toThrow(/strict immediate transaction/);
        db.exec('COMMIT');
      }
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_journal').get()).toEqual({ n: 0 });
      expect(strictV2Write(db, () => appendStrictV2Event(db, event(), null)).revision).toBe(1);
    } finally {
      db.close();
    }
  });

  it('rejects a continuation attempting a guarded write after rollback', async () => {
    const db = strictV2Fixture();
    try {
      let continuation: Promise<unknown> | undefined;
      expect(() =>
        strictV2Write(db, () => {
          continuation = Promise.resolve().then(() => appendStrictV2Event(db, event(), null));
          return continuation;
        }),
      ).toThrow(/must be synchronous/);
      await expect(continuation).rejects.toThrow(/strict immediate transaction/);
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_journal').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it('rolls back a callback returning a promise and clears ownership after failure', () => {
    const db = strictV2Fixture();
    try {
      expect(() =>
        strictV2Write(db, () => {
          appendStrictV2Event(db, event(), null);
          return Promise.resolve('not synchronous');
        }),
      ).toThrow(/must be synchronous/);
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_journal').get()).toEqual({ n: 0 });
      expect(() => appendStrictV2Event(db, event(), null)).toThrow(/strict immediate transaction/);
      expect(strictV2Write(db, () => appendStrictV2Event(db, event(), null)).revision).toBe(1);
    } finally {
      db.close();
    }
  });
});
