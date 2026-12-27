import { describe, expect, it } from 'vitest';
import { appendStrictV2Event, type StrictV2Event } from '../../src/db/strict-v2-journal.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  findStrictV2Decision,
  recordStrictV2Decision,
  type StrictV2Decision,
} from '../../src/db/strict-v2-decisions.js';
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
    arguments: { x: 1 },
    child: { id: 'child', expectedRevision: 0, checkpoint: { version: 2 } },
    createdAt: 'now',
  };
}
function decision(): StrictV2Decision {
  return {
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
    code: 'stale_preview',
    generation: null,
    decidedAt: 'now',
  };
}

describe('strict v2 persistence primitives', () => {
  it('commits checkpoint, contiguous journal and exact result atomically and fences mutations', () => {
    const db = strictV2Fixture();
    try {
      const e = event();
      expect(strictV2Write(db, () => appendStrictV2Event(db, e, { invisible: 'result' }))).toEqual({
        result: { invisible: 'result' },
        revision: 1,
        replayed: false,
      });
      expect(
        strictV2Write(db, () =>
          appendStrictV2Event(db, { ...e, createdAt: 'later' }, { ignored: true }),
        ),
      ).toEqual({ result: { invisible: 'result' }, revision: 1, replayed: true });
      expect(() =>
        strictV2Write(db, () => appendStrictV2Event(db, { ...e, arguments: { x: 2 } }, null)),
      ).toThrow(/conflict/);
      expect(() =>
        strictV2Write(db, () => appendStrictV2Event(db, { ...e, operationId: 'other' }, null)),
      ).toThrow(/checkpoint conflict/);
      expect(() =>
        strictV2Write(db, () =>
          appendStrictV2Event(db, { ...e, operationId: 'other', processIdentity: 'wrong' }, null),
        ),
      ).toThrow(/lease/);
      expect(() =>
        strictV2Write(db, () =>
          appendStrictV2Event(db, { ...e, operationId: 'other', handshakeNonceId: 'wrong' }, null),
        ),
      ).toThrow(/lease/);
      expect(() =>
        strictV2Write(db, () => appendStrictV2Event(db, { ...e, handshakeNonceId: 'wrong' }, null)),
      ).toThrow(/conflict/);
      expect(db.prepare('SELECT root_revision FROM strict_v2_roots').get()).toEqual({
        root_revision: 1,
      });
      expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').get()).toEqual({
        child_revision: 1,
      });
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_journal').get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it('rolls back every event write when a later publication fails', () => {
    const db = strictV2Fixture();
    try {
      expect(() =>
        strictV2Write(db, () => {
          appendStrictV2Event(db, event(), null);
          throw new Error('publication failed');
        }),
      ).toThrow(/publication failed/);
      expect(db.prepare('SELECT root_revision FROM strict_v2_roots').get()).toEqual({
        root_revision: 0,
      });
      expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').get()).toEqual({
        child_revision: 0,
      });
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_operation_receipts').get()).toEqual({
        n: 0,
      });
    } finally {
      db.close();
    }
  });

  it('persists and reconciles exact approvals, including rejected decisions', () => {
    const db = strictV2Fixture();
    try {
      const d = decision();
      expect(findStrictV2Decision(db, 'root', 'req')).toBeNull();
      expect(strictV2Write(db, () => recordStrictV2Decision(db, d))).toEqual(d);
      expect(findStrictV2Decision(db, 'root', 'req')).toEqual(d);
      expect(
        strictV2Write(db, () => recordStrictV2Decision(db, { ...d, code: 'different' })),
      ).toEqual(d);
      expect(() =>
        strictV2Write(db, () =>
          recordStrictV2Decision(db, { ...d, approval: { ...d.approval, approvedCapUsd: 9 } }),
        ),
      ).toThrow(/conflict/);
      expect(() =>
        strictV2Write(db, () =>
          recordStrictV2Decision(db, {
            ...d,
            approval: { ...d.approval, requestId: 'bad', approvedCapUsd: NaN },
          }),
        ),
      ).toThrow(/approval/);
    } finally {
      db.close();
    }
  });

  it('refuses altered pragmas and nesting, and rechecks on reconnect', () => {
    const db = strictV2Fixture();
    try {
      db.pragma('recursive_triggers = OFF');
      expect(() => strictV2Write(db, () => null)).toThrow(/recursive_triggers/);
      prepareStrictV2Writer(db);
      expect(() => strictV2Write(db, () => strictV2Write(db, () => null))).toThrow(/nest/);
      db.pragma('synchronous = NORMAL');
      expect(() => strictV2Write(db, () => null)).toThrow(/synchronous/);
    } finally {
      db.close();
    }
  });
});
