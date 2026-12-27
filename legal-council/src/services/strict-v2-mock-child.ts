import type Database from 'better-sqlite3';
import { adaptVerifiedStrictV2History } from '../db/strict-v2-adapter-validated.js';
import { validateStrictV2ActiveHistory } from '../engine/strict-validator-v2.js';
import {
  bootstrapStrictV2HandshakenMockChild,
  prepareStrictV2HandshakenMockChild,
} from './strict-v2-bootstrap.js';
import { createStrictV2WorkerStore } from './strict-v2-experimental.js';
import { runStrictV2ClaimedLifecycle } from './strict-v2-lifecycle-drain.js';

/**
 * Experimental offline child path only. It reserves under the child's IPC identity,
 * executes using a locally owned mock transport, and never settles the root reservation.
 * Neither IPC participation nor a drained result authorizes production launch or recovery.
 */
export async function runStrictV2HandshakenMockChild(
  db: Database.Database,
  prepared: Parameters<typeof bootstrapStrictV2HandshakenMockChild>[1],
  timeoutMs = 5000,
  interruptAfterTurn?: number,
) {
  if (
    interruptAfterTurn !== undefined &&
    (!Number.isSafeInteger(interruptAfterTurn) || interruptAfterTurn < 1)
  )
    throw new Error('Invalid mock checkpoint interruption turn');
  const detached = structuredClone(prepared);
  const preparedChild = await prepareStrictV2HandshakenMockChild(db, detached, timeoutMs);
  const rootId = preparedChild.rootId;
  const lease = { rootId, epoch: 1 };
  const binding = {
    engineRevision: 'strict-worker-v1' as const,
    pricingVersion: 'token-v1' as const,
    credentialScope: '',
  };
  return runStrictV2ClaimedLifecycle(db, rootId, preparedChild.reserve, (owner) => {
    const { store, writes } = createStrictV2WorkerStore(
      {
        db,
        generation: lease.epoch,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
      },
      binding,
      owner,
    );
    return {
      owner,
      lease,
      store,
      writes,
      interruptAfterCheckpoint:
        interruptAfterTurn === undefined
          ? undefined
          : (checkpoint) => checkpoint.machine.turnsTaken >= interruptAfterTurn,
      trusted: {
        validate: () => {
          if (!validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, rootId), binding).ok)
            throw new Error('Strict v2 mock history invalid');
          return true;
        },
      },
    };
  });
}
