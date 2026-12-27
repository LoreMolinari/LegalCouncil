import type { StrictV2Bytes } from './strict-v2-history.js';

export interface GenerationPricingHistoryRecord {
  readonly rootId: string;
  readonly generation: number;
  readonly evidence: StrictV2Bytes;
}

export interface GenerationPricingEvidenceMarker {
  readonly rootId: string;
  readonly generation: number;
  readonly evidenceSha256: string;
}

/** A successful check is not admission, execution, provider authentication, or billing proof. */
export type GenerationPricingEvidenceValidator = (
  evidence: Readonly<Record<string, unknown>>,
  identity: { readonly rootId: string; readonly generation: number },
) => boolean;
