/** A transport-neutral view of whether a run may be considered for resume. */
export interface ResumePreview {
  runId: string;
  eligible: boolean;
  reason: string | null;
  recordedSpendUsd: number;
  lifetimeCapUsd: number;
  remainingUsd: number;
  provider: string | null;
  model: string | null;
  uncertainCharges: boolean;
  /** A preview token is not authorization to resume a run. */
  previewToken: string | null;
}

/**
 * Approval of a specific resume preview. Acknowledging unknown charges is never permission to
 * retry uncertain calls. The request ID and the exact original payload are both necessary to
 * reconcile an uncertain admission outcome.
 */
export interface ResumeApproval {
  requestId: string;
  previewToken: string;
  approvedCapUsd: number;
  confirmCost: true;
  acknowledgeUncertainCharges: true;
}
