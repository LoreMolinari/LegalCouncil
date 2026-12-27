import Database from 'better-sqlite3';
import { verifyStrictV2PrespawnObservedBinding } from '../db/strict-v2-prespawn-observed-binding.js';
import { settleExperimentalStrictV2PricedOutcome } from '../db/strict-v2-priced-root-settlement.js';
import { validateGenerationPricingEvidence } from '../engine/generation-pricing-evidence.js';
import { verifyStrictV2GenerationHistory } from '../engine/strict-validator-v2-generations.js';
import { verifyStrictV2PricedFinalSettlement } from '../engine/strict-validator-v2-settlement.js';
import type { StrictV2PersistedGenerationPricingContract } from '../types/strict-v2-replay-contract.js';
import type { startStrictV2Child } from './strict-v2-startup-protocol.js';
import {
  finishStrictV2PrespawnConfigured,
  type ConfiguredOutcome,
} from './strict-v2-prespawn-configured-settlement.js';

type Evidence = Awaited<ReturnType<typeof startStrictV2Child>>;

const bindingAttempts = 3;
const bindingRetryDelayMs = 25;

async function observedBinding(db: Database.Database, evidence: Evidence): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return verifyStrictV2PrespawnObservedBinding(db, evidence);
    } catch (error) {
      if (
        attempt >= bindingAttempts ||
        !(error instanceof Database.SqliteError) ||
        (error.code !== 'SQLITE_BUSY' && error.code !== 'SQLITE_LOCKED')
      )
        throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, bindingRetryDelayMs));
    }
  }
}

const pricing: StrictV2PersistedGenerationPricingContract = {
  validateEvidence: (evidence, identity) =>
    validateGenerationPricingEvidence(evidence, identity).ok,
  verify: (history, compatibility, evidence) =>
    verifyStrictV2GenerationHistory(history, compatibility, {
      ...evidence,
      dates: [],
      verifyDate: () => false,
    }),
};

/**
 * Internal opt-in only. The caller must supervise the exact child and establish
 * exclusive child-owned dispatch and transport drain before providing eligibility.
 */
export function finishExperimentalPricedStrictV2PrespawnConfigured(
  db: Database.Database,
  control: { ready: Promise<Evidence>; exited: Promise<unknown> },
  stop: () => void,
  takeEligibility: () => boolean,
  credentialScope: string,
): Promise<ConfiguredOutcome> {
  let observedEvidence: Evidence | undefined;
  return finishStrictV2PrespawnConfigured(control, stop, takeEligibility, (evidence) => {
    if (typeof credentialScope !== 'string' || !credentialScope || credentialScope.length > 512)
      throw new Error('Priced configured settlement unavailable; reservation retained');
    observedEvidence = evidence;
    return { status: 'reservation_retained' };
  }).then(async (gate) => {
    if (!observedEvidence) return gate;
    try {
      const evidence = observedEvidence;
      const handshakeNonceId = await observedBinding(db, evidence);
      const receipt = settleExperimentalStrictV2PricedOutcome(
        db,
        {
          rootId: evidence.rootId,
          generation: evidence.generation,
          workerPid: evidence.pid,
          processIdentity: evidence.processIdentity,
          handshakeNonceId,
        },
        {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope,
        },
        pricing,
        (input, compatibility, evidence) =>
          verifyStrictV2PricedFinalSettlement(input, compatibility, {
            ...evidence,
            dates: [],
            verifyDate: () => false,
          }),
      );
      return { status: 'settled', workerStatus: receipt.status, spendUsd: receipt.spendUsd };
    } catch {
      stop();
      await control.exited;
      return { status: 'reservation_retained' };
    }
  });
}
