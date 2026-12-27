import type Database from 'better-sqlite3';
import { isMainThread } from 'node:worker_threads';
import {
  claimStrictV2Execution,
  type StrictV2ExecutionClaim,
} from '../db/strict-v2-execution-claim.js';
import { answerStrictV2Parent } from './strict-v2-handshake.js';

type Binding = { rootId: string; generation: number };
type Evidence = Awaited<ReturnType<typeof answerStrictV2Parent>>;

export type StrictV2OwnedHandoff = {
  readonly evidence: Readonly<Evidence>;
  readonly databaseIdentity: string;
  assertHeld(): void;
  releaseAfterDrain(): void;
};

/**
 * Child-side handoff seam: authenticate the private parent IPC channel, then acquire
 * the per-database/root execution claim before reservation or dispatch. The caller must
 * retain this capability, verify its evidence in the reservation transaction, check the
 * persisted lease before each dispatch, and call releaseAfterDrain only after a verified
 * local drain. Failure retains an acquired claim.
 */
export async function acquireStrictV2OwnedHandoffWithBinder<T extends object>(
  db: Database.Database,
  binding: Binding,
  bind: (context: {
    claim: StrictV2ExecutionClaim;
    evidence: Readonly<Evidence>;
    assertHeld: () => void;
  }) => T,
  timeoutMs = 5000,
): Promise<StrictV2OwnedHandoff & T> {
  if (!isMainThread) throw new Error('Strict v2 owned handoff unavailable');
  const expected = { rootId: binding.rootId, generation: binding.generation };
  const evidence = await answerStrictV2Parent(expected, timeoutMs);
  if (
    !process.connected ||
    evidence.pid !== process.pid ||
    evidence.rootId !== expected.rootId ||
    evidence.generation !== expected.generation
  )
    throw new Error('Strict v2 owned handoff disconnected or mismatched');

  const claim = claimStrictV2Execution(db, expected.rootId);
  let state: 'held' | 'lost' | 'released' = 'held';
  const assertHeld = () => {
    if (state !== 'held') throw new Error('Strict v2 owned handoff lost');
    try {
      if (!process.connected) throw new Error('Strict v2 parent disconnected');
      claim.assertHeld();
    } catch (error) {
      state = 'lost';
      throw error;
    }
  };
  assertHeld();
  return Object.freeze({
    evidence,
    databaseIdentity: claim.databaseIdentity,
    assertHeld,
    ...bind({ claim, evidence, assertHeld }),
    releaseAfterDrain() {
      assertHeld();
      try {
        claim.release();
        state = 'released';
      } catch (error) {
        state = 'lost';
        throw error;
      }
    },
  });
}

export function acquireStrictV2OwnedHandoff(
  db: Database.Database,
  binding: Binding,
  timeoutMs = 5000,
): Promise<StrictV2OwnedHandoff> {
  return acquireStrictV2OwnedHandoffWithBinder(db, binding, () => ({}), timeoutMs);
}
