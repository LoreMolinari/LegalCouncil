import type Database from 'better-sqlite3';
import type { RunSnapshot } from '../types/run-store.js';
import type {
  StrictV2Bytes,
  StrictV2History,
  StrictV2Snapshot,
} from '../types/strict-v2-history.js';
import type { StrictV2PreviewGenerationPricingContract } from '../types/strict-v2-replay-contract.js';
import { strictV2Decode } from '../types/strict-v2-canonical.js';
import { canonicalJsonSha256 } from './strict-v2-canonical.js';

export interface ExperimentalPrespawnPricing {
  readonly pricing: StrictV2PreviewGenerationPricingContract;
  readonly propose: (
    snapshot: Readonly<RunSnapshot>,
    rootId: string,
    generation: number,
    basePreviewToken: string,
  ) =>
    | { readonly ok: true; readonly evidence: StrictV2Bytes; readonly previewToken: string }
    | { readonly ok: false; readonly reason: string };
}

export function verifiedPrespawnPricingProposal(
  db: Database.Database,
  rootId: string,
  generation: number,
  basePreviewToken: string,
  history: StrictV2History,
  pricing: ExperimentalPrespawnPricing,
): { evidence: Readonly<Record<string, unknown>>; sha256: string; previewToken: string } {
  const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
  const before = db.prepare('SELECT total_changes() AS changes').get() as { changes: number };
  const proposal = pricing.propose(
    structuredClone(snapshot.run),
    rootId,
    generation,
    basePreviewToken,
  );
  const after = db.prepare('SELECT total_changes() AS changes').get() as { changes: number };
  if (before.changes !== after.changes)
    throw new Error('Generation pricing proposal changed the database');
  if (!proposal || proposal.ok !== true) throw new Error('Generation pricing proposal unavailable');
  const evidence = strictV2Decode(proposal.evidence);
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence))
    throw new Error('Invalid generation pricing proposal');
  if (
    typeof proposal.previewToken !== 'string' ||
    proposal.previewToken !==
      canonicalJsonSha256({
        domain: 'strict-v2-generation-pricing-preview-v1',
        rootId,
        generation,
        basePreviewToken,
        evidenceSha256: proposal.evidence.sha256,
      })
  )
    throw new Error('Invalid generation pricing proposal');
  return {
    evidence: evidence as Readonly<Record<string, unknown>>,
    sha256: proposal.evidence.sha256,
    previewToken: proposal.previewToken,
  };
}
