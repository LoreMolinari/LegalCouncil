import type { StrictV2Compatibility, StrictV2History } from './strict-v2-history.js';

export type StrictV2FinalStatus = 'completed' | 'stopped' | 'stopped_at_cap';

export interface StrictV2FinalSettlementReceipt {
  version: 1;
  rootId: string;
  generation: number;
  workerPid: number;
  processIdentity: string;
  handshakeNonceId: string;
  rootRevision: number;
  historySha256: string;
  capUsd: number;
  spendUsd: number;
  status: StrictV2FinalStatus;
  children: { id: string; status: StrictV2FinalStatus }[];
  completedAt: string;
}

export interface StrictV2PricedFinalSettlementReceipt extends Omit<
  StrictV2FinalSettlementReceipt,
  'version'
> {
  version: 2;
  pricingEvidenceSha256: string;
  durableEvidenceSha256: string;
}

export interface StrictV2FinalSettlementInput {
  history: StrictV2History;
  receipt: StrictV2FinalSettlementReceipt;
}

export type StrictV2FinalSettlementValidator = (
  input: StrictV2FinalSettlementInput,
  compatibility: StrictV2Compatibility,
) => StrictV2FinalSettlementReceipt;
