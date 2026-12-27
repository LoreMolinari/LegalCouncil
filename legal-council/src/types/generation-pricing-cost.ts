import type {
  GenerationPricingEvidenceMarker,
  GenerationPricingHistoryRecord,
} from './generation-pricing-history.js';
import type { StrictV2DispatchBound } from './strict-v2-dispatch.js';
import type { StrictV2Cost } from './strict-v2-history.js';

export interface GenerationPricingCostContext {
  readonly rootId: string;
  readonly generation: number;
  readonly provider: string;
  readonly model: string;
  readonly record: GenerationPricingHistoryRecord;
  readonly marker: GenerationPricingEvidenceMarker;
}

export interface GenerationPricingCall {
  readonly callId: string;
  readonly childId: string;
  readonly bound: StrictV2DispatchBound;
  readonly cost: StrictV2Cost;
}
