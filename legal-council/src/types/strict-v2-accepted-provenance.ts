import type { StrictV2Decision } from './strict-v2-decision.js';

export type StrictV2AcceptedProvenanceLookup =
  | { status: 'pending_or_unknown' }
  | { status: 'rejected_unverified' }
  | { status: 'accepted_unverified' };

export type StrictV2AcceptedEvidence = {
  status: 'consistent_unverified';
  admissionAllowed: false;
  receipt: StrictV2Decision;
};
