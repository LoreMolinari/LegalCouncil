import type { Sentenza, TranscriptEntry } from './engine.js';
import type { ActorResult, ChildCheckpoint, RunSnapshot } from './run-store.js';
import type { StrictV2DispatchBound } from './strict-v2-dispatch.js';

/** Proposed v2 replay input. The collector must read every row in one SQLite snapshot.
 * Prototype strict_* records are not evidence of this protocol. No production collector exists. */
export interface StrictV2Bytes {
  json: string;
  sha256: string;
}
export interface StrictV2Snapshot {
  protocol: 2;
  origin: 'strict-initial-launch';
  engineRevision: 'strict-worker-v1';
  pricing: {
    version: 'token-v1';
    inputUsdPerMillion: number;
    outputUsdPerMillion: number;
    policy?: { [key: string]: import('./run-store.js').Json };
  };
  run: RunSnapshot;
}
export interface StrictV2Cost {
  id: string;
  runId: string;
  timestamp: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}
export interface StrictV2UncertainCost {
  id: string;
  runId: string;
  timestamp: string;
  provider: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd: number;
}
export type StrictV2Event =
  | { type: 'launch'; snapshotSha256: string; ownerPid: number; processIdentity: string }
  | { type: 'open'; childId: string; preRevision: number; checkpointSha256: string }
  | {
      type: 'dispatch';
      childId: string;
      preRevision: number;
      actorIndex: number;
      callId: string;
      bound?: StrictV2DispatchBound;
      checkpointSha256: string;
    }
  | {
      type: 'cap_refusal';
      childId: string;
      preRevision: number;
      actorIndex: number;
      bound: StrictV2DispatchBound;
      checkpointSha256: string;
    }
  | {
      type: 'success';
      childId: string;
      preRevision: number;
      actorIndex: number;
      callId: string;
      result: ActorResult;
      cost: StrictV2Cost;
      transcript: TranscriptEntry | null;
      checkpointSha256: string;
    }
  | {
      type: 'failure';
      childId: string;
      preRevision: number;
      actorIndex: number;
      callId: string;
      error: string;
      cost: StrictV2UncertainCost | null;
      checkpointSha256: string;
    }
  | { type: 'retire'; childId: string; preRevision: number; checkpointSha256: string }
  | {
      type: 'finish';
      childId: string;
      preRevision: number;
      status: 'completed' | 'stopped' | 'stopped_at_cap';
      checkpointSha256: string;
    }
  | { type: 'drain'; ownerPid: number; processIdentity: string; state: 'drained' | 'orphaned' }
  | { type: 'error' };
export interface StrictV2JournalEntry {
  version: 2;
  rootId: string;
  revision: number;
  generation: number;
  operationId: string;
  previousSha256: string | null;
  event: StrictV2Event;
}
interface StrictV2Attempt {
  rootId: string;
  generation: number;
  ownerPid: number | null;
  processIdentity: string | null;
  state: 'unbound' | 'active' | 'drained' | 'orphaned' | 'abandoned';
}
export interface StrictV2Call {
  rootId: string;
  generation: number;
  childId: string;
  turnOrdinal: number;
  actorIndex: number;
  callId: string;
  state: 'dispatched' | 'committed' | 'uncertain';
}
export interface StrictV2History {
  snapshot: StrictV2Bytes;
  journal: StrictV2Bytes[];
  /** Independently collected immutable operation receipts, in any order. */
  operationReceipts: { operationId: string; journalSha256: string }[];
  root: {
    id: string;
    status: 'running' | 'errored';
    revision: number;
    capUsd: number;
    spendUsd: number;
  };
  children: { childId: string; parentId: string; terminal: boolean; checkpoint: StrictV2Bytes }[];
  attempts: StrictV2Attempt[];
  calls: StrictV2Call[];
  costs: StrictV2UncertainCost[];
  transcripts: TranscriptEntry[];
  outcomes: Sentenza[];
}
/* Admission additionally requires independently collected operation arguments/results, call
 * receipts, decisions and full raw run/outcome rows. Replay does not consume these yet and
 * cannot authorize admission; never synthesize them from journal projections. */

/** The service must independently resolve this from the actual credential; never supply an
 * arbitrary boolean. The replay comparison is not itself proof of credential ownership. */
export interface StrictV2Compatibility {
  engineRevision: 'strict-worker-v1';
  pricingVersion: 'token-v1';
  credentialScope: string;
}
export interface StrictV2ReplayState {
  snapshot: StrictV2Snapshot;
  children: Map<string, ChildCheckpoint>;
  attempts: StrictV2Attempt[];
  calls: StrictV2Call[];
  costs: StrictV2UncertainCost[];
  transcripts: TranscriptEntry[];
  outcomes: Sentenza[];
  capRefused: boolean;
  /** Root status, not attempt state or proof that its budget was released. */
  status: 'running' | 'errored';
}
