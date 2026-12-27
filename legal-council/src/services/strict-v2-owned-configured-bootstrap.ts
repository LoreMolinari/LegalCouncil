import type Database from 'better-sqlite3';
import { validateStrictV2Initial } from '../engine/strict-v2-initial-validator.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import {
  bootstrapStrictV2ConfiguredLaunch,
  type prepareStrictV2ConfiguredLaunch,
} from './strict-v2-configured-preparation.js';
import { acquireStrictV2OwnedHandoff } from './strict-v2-owned-handoff.js';

type PreparedLaunch = Awaited<ReturnType<typeof prepareStrictV2ConfiguredLaunch>>;

interface OwnedConfiguredBootstrap {
  readonly handoff: {
    readonly evidence: Readonly<{
      pid: number;
      rootId: string;
      generation: number;
      processIdentity: string;
      handshakeId: string;
    }>;
    readonly databaseIdentity: string;
    assertHeld(): void;
    releaseAfterDrain(): void;
  };
  readonly owner: Readonly<{ pid: number; processIdentity: string; handshakeId: string }>;
  readonly rootId: string;
  reserve(): void;
}

/**
 * Acquire the child-side claim before reserving configured direct-provider evidence.
 * This does not start a worker, authorize dispatch, or release a reservation.
 * The claim and parent channel are cooperative, not an OS-level execution fence.
 */
export async function prepareStrictV2OwnedConfiguredBootstrap(
  db: Database.Database,
  prepared: PreparedLaunch,
): Promise<OwnedConfiguredBootstrap> {
  const detached = JSON.parse(strictV2Encode(prepared).json) as PreparedLaunch;
  validateStrictV2Initial(detached.snapshot, detached.checkpoints);
  const rootId = detached.snapshot.run.root.id;
  const handoff = await acquireStrictV2OwnedHandoff(db, { rootId, generation: 1 });
  const { pid, processIdentity, handshakeId } = handoff.evidence;
  const owner = Object.freeze({ pid, processIdentity, handshakeId });
  let attempted = false;
  return {
    handoff,
    owner,
    rootId,
    reserve() {
      if (attempted) throw new Error('Strict v2 reservation already attempted');
      attempted = true;
      handoff.assertHeld();
      bootstrapStrictV2ConfiguredLaunch(db, detached, owner, handoff.assertHeld);
    },
  };
}
