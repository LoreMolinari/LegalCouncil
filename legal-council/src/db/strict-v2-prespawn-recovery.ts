import type Database from 'better-sqlite3';
import type {
  StrictV2AcceptedPricingContract,
  StrictV2GenerationContract,
} from '../types/strict-v2-replay-contract.js';
import { lookupStrictV2AtomicDecisionInTransaction } from './strict-v2-accepted-receipt.js';
import { decodeCanonicalBlob } from './strict-v2-canonical.js';
import { replayExperimentalPersistedStrictV2Generations } from './strict-v2-adapter-generations.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing-adapter.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from './strict-v2-attempt-migration.js';
import { strictV2Write } from './strict-v2-connection.js';
import { claimStrictV2Execution } from './strict-v2-execution-claim.js';
import { claimStrictV2Parent } from './strict-v2-parent-claim.js';
import { assertStrictV2ParentProvenanceSchema } from './strict-v2-parent-provenance.js';
import { abandonStrictV2PrespawnInTransaction } from './strict-v2-prespawn-abandon.js';
import { assertStrictV2VersionedSchema } from './strict-v2-versioned-schema.js';

export function readStrictV2RecoveryCredentialScope(db: Database.Database, rootId: string): string {
  const row = db
    .prepare('SELECT snapshot_bytes, snapshot_sha256 FROM main.strict_v2_roots WHERE root_id = ?')
    .get(rootId) as { snapshot_bytes: unknown; snapshot_sha256: unknown } | undefined;
  if (!row) throw new Error('Strict v2 recovery snapshot unavailable');
  const snapshot = decodeCanonicalBlob(row.snapshot_bytes, row.snapshot_sha256) as {
    run?: { provider?: { credentialScope?: unknown } };
  } | null;
  const credentialScope = snapshot?.run?.provider?.credentialScope;
  if (typeof credentialScope !== 'string' || !credentialScope || credentialScope.length > 512)
    throw new Error('Strict v2 recovery credential scope unavailable');
  return credentialScope;
}

function recoverUnbound(
  db: Database.Database,
  rootId: string,
  replay: () => void,
  pricing?: StrictV2AcceptedPricingContract,
): number {
  assertStrictV2ParentProvenanceSchema(db);
  if (assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS) !== 18)
    throw new Error('Strict v2 parent provenance unavailable');
  const row = db
    .prepare(
      `SELECT attempt.generation, attempt.started_at, provenance.request_id, provenance.created_at
       FROM main.strict_v2_roots root
       JOIN main.strict_v2_attempts attempt ON attempt.root_id = root.root_id
         AND attempt.generation = root.active_generation
       JOIN main.strict_v2_parent_provenance provenance ON provenance.root_id = attempt.root_id
         AND provenance.generation = attempt.generation
       WHERE root.root_id = ? AND attempt.state = 'unbound'`,
    )
    .get(rootId) as
    { generation: number; started_at: string; request_id: string; created_at: string } | undefined;
  if (!row || row.started_at !== row.created_at)
    throw new Error('Strict v2 recoverable unbound generation unavailable');
  const decision = lookupStrictV2AtomicDecisionInTransaction(db, rootId, row.request_id, pricing);
  if (
    decision.status !== 'recorded' ||
    decision.receipt.decision !== 'accepted' ||
    decision.receipt.generation !== row.generation ||
    decision.receipt.decidedAt !== row.created_at
  )
    throw new Error('Strict v2 parent provenance inconsistent');
  replay();
  abandonStrictV2PrespawnInTransaction(db, rootId, row.generation);
  replay();
  return row.generation;
}

export function recoverStrictV2UnboundPrespawn(
  db: Database.Database,
  rootId: string,
  generations: StrictV2GenerationContract,
): number {
  return recoverWithClaims(db, rootId, () => {
    replayExperimentalPersistedStrictV2Generations(db, rootId, generations);
  });
}

export function recoverExperimentalPricedStrictV2UnboundPrespawn(
  db: Database.Database,
  rootId: string,
  contract: StrictV2AcceptedPricingContract,
): number {
  if (!contract || !contract.compatibility || !contract.pricing)
    throw new Error('Generation pricing verification unavailable');
  return recoverWithClaims(
    db,
    rootId,
    () => {
      adaptExperimentalPersistedGenerationPricing(
        db,
        rootId,
        contract.compatibility,
        contract.pricing,
      );
    },
    contract,
  );
}

function recoverWithClaims(
  db: Database.Database,
  rootId: string,
  replay: () => void,
  pricing?: StrictV2AcceptedPricingContract,
): number {
  const parent = claimStrictV2Parent(db, rootId);
  try {
    const worker = claimStrictV2Execution(db, rootId);
    try {
      return strictV2Write(db, () => {
        parent.assertHeld();
        worker.assertHeld();
        const generation = recoverUnbound(db, rootId, replay, pricing);
        parent.assertHeld();
        worker.assertHeld();
        return generation;
      });
    } finally {
      worker.release();
    }
  } finally {
    parent.release();
  }
}
