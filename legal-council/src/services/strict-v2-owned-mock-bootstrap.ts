import type Database from 'better-sqlite3';
import { validateStrictV2Initial } from '../engine/strict-v2-initial-validator.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { assertLaunchWithinGlobalBudget } from './run-launch.js';
import { findProcedureForProfile } from './run-setup.js';
import { readConfig } from './settings.js';
import { bootstrapValidatedStrictV2Launch } from './strict-v2-bootstrap.js';
import type { prepareStrictV2MockLaunch } from './strict-v2-launch-preparation.js';
import { acquireStrictV2OwnedHandoff } from './strict-v2-owned-handoff.js';

type PreparedLaunch = ReturnType<typeof prepareStrictV2MockLaunch>;

interface OwnedMockBootstrap {
  handoff: {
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
  owner: Readonly<{ pid: number; processIdentity: string; handshakeId: string }>;
  rootId: string;
  reserve(): void;
}

function mockBudget(
  db: Database.Database,
  prepared: PreparedLaunch,
  assertHeld: () => void,
): number {
  assertHeld();
  const settings = readConfig(db);
  if (settings.default_provider.value !== 'mock')
    throw new Error('Strict v2 mock provider configuration changed before reservation');
  const procedure = findProcedureForProfile(
    prepared.snapshot.run.root.procedure_id,
    prepared.snapshot.run.root.profile,
  );
  if (strictV2Encode(procedure).json !== strictV2Encode(prepared.snapshot.run.procedure).json)
    throw new Error('Strict v2 procedure changed before reservation');
  return assertLaunchWithinGlobalBudget(db, prepared.snapshot.run.root.cost_cap_usd);
}

function validateMockLaunch(prepared: PreparedLaunch): void {
  const provider = prepared.snapshot.run.provider;
  const pricing = prepared.snapshot.pricing;
  if (
    provider.provider !== 'mock' ||
    provider.model !== 'mock' ||
    provider.baseUrl !== '' ||
    provider.credentialScope !== '' ||
    pricing.inputUsdPerMillion !== 0 ||
    pricing.outputUsdPerMillion !== 0
  )
    throw new Error('Strict v2 child bootstrap requires an offline mock');
  validateStrictV2Initial(prepared.snapshot, prepared.checkpoints);
}

/**
 * Authenticate and claim once, then reserve the offline mock launch using that same evidence and claim.
 */
export async function prepareStrictV2OwnedMockBootstrap(
  db: Database.Database,
  prepared: PreparedLaunch,
): Promise<OwnedMockBootstrap> {
  const detached = JSON.parse(strictV2Encode(prepared).json) as PreparedLaunch;
  validateMockLaunch(detached);
  const rootId = detached.snapshot.run.root.id;
  const handoff = await acquireStrictV2OwnedHandoff(db, { rootId, generation: 1 });
  const { pid, processIdentity, handshakeId } = handoff.evidence;
  const owner = Object.freeze({ pid, processIdentity, handshakeId });
  let reserved = false;
  return {
    handoff,
    owner,
    rootId,
    reserve() {
      if (reserved) throw new Error('Strict v2 reservation already attempted');
      reserved = true;
      handoff.assertHeld();
      bootstrapValidatedStrictV2Launch(db, { ...detached, owner }, (connection) =>
        mockBudget(connection, detached, handoff.assertHeld),
      );
    },
  };
}
