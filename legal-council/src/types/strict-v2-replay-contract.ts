import type {
  StrictV2Compatibility,
  StrictV2Event,
  StrictV2History,
  StrictV2ReplayState,
  StrictV2Snapshot,
} from './strict-v2-history.js';
import type {
  GenerationPricingEvidenceMarker,
  GenerationPricingEvidenceValidator,
  GenerationPricingHistoryRecord,
} from './generation-pricing-history.js';

export interface StrictV2ReplayContract {
  generations?: StrictV2GenerationContract;
  /** Explicit experimental opt-in; its policy must validate using the supplied pricing. */
  generationPricing?: StrictV2WorkerGenerationPricingContract;
  /** Required for legacy multi-generation worker reads and in-flight settlement. */
  validateGenerations?: StrictV2GenerationPolicy;
  initial(snapshot: StrictV2Snapshot): StrictV2ReplayState;
  replay(state: StrictV2ReplayState, event: StrictV2Event, generation: number): void;
  validate(
    history: StrictV2History,
    compatibility: StrictV2Compatibility,
  ): { ok: boolean; spendUsd?: number };
}

/**
 * Trusted, synchronous, read-only policy over a complete verified history. The caller
 * chooses the boundary mode and independently checks it after policy acceptance.
 * Success must return the exact finite non-negative recorded spend; it is not admission authority.
 */
export type StrictV2GenerationPolicy = (
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
  context: { mode: 'preview' | 'active' | 'in-flight' },
) => { ok: boolean; spendUsd?: number };

export interface StrictV2VerifiedGenerationPricing {
  readonly records: readonly GenerationPricingHistoryRecord[];
  readonly markers: readonly GenerationPricingEvidenceMarker[];
}

export interface StrictV2GenerationContract {
  replay(history: StrictV2History): StrictV2ReplayState;
  verify(history: StrictV2History, compatibility: StrictV2Compatibility): StrictV2ReplayState;
}

export interface StrictV2PersistedGenerationPricingContract {
  validateEvidence: GenerationPricingEvidenceValidator;
  verify(
    history: StrictV2History,
    compatibility: StrictV2Compatibility,
    pricing: StrictV2VerifiedGenerationPricing,
  ): StrictV2ReplayState;
}

/** Trusted synchronous callbacks; success does not authorize admission or provider retry. */
export interface StrictV2WorkerGenerationPricingContract extends StrictV2PersistedGenerationPricingContract {
  validate(
    history: StrictV2History,
    compatibility: StrictV2Compatibility,
    context: { mode: 'active' | 'in-flight' },
    pricing: StrictV2VerifiedGenerationPricing,
  ): { ok: boolean; spendUsd?: number };
}

export interface StrictV2PreviewGenerationPricingContract extends StrictV2PersistedGenerationPricingContract {
  validate(
    history: StrictV2History,
    compatibility: StrictV2Compatibility,
    context: { mode: 'preview' },
    pricing: StrictV2VerifiedGenerationPricing,
  ): { ok: boolean; spendUsd?: number };
}

export interface StrictV2AcceptedPricingContract {
  readonly compatibility: StrictV2Compatibility;
  readonly pricing: StrictV2PersistedGenerationPricingContract;
}
