/** Internal provisional approval data shared by strict-v2 persistence and verification. */
export interface StrictV2Approval {
  version: 2;
  rootId: string;
  requestId: string;
  previewToken: string;
  approvedCapUsd: number;
  confirmCost: true;
  acknowledgeUncertainCharges: true;
}

export interface StrictV2Decision {
  approval: StrictV2Approval;
  decision: 'accepted' | 'rejected';
  code: string;
  generation: number | null;
  decidedAt: string;
}
