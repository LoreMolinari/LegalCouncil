/**
 * Store contracts shared by the engine and database. LegacyRunStore is used by the current
 * engine; RunStore describes a proposed strict resume protocol and has no production adapter.
 */

import type {
  CostEvent,
  Dossier,
  ProcedureDefinition,
  RunConfig,
  Sentenza,
  TranscriptActType,
  TranscriptEntry,
  TurnDef,
} from './engine.js';

/** One transcript entry to append. The store assigns the sequence number and the timestamp. */
export interface TranscriptAppend {
  id: string;
  run_id: string;
  actor: string;
  actType: TranscriptActType;
  content: string;
  isAiGenerated: boolean;
  phaseId: string;
  turnAct: string;
}

/** One provider call's cost to record. The store assigns the timestamp. */
export interface CostRecord {
  id: string;
  runId: string;
  provider: string;
  model: string;
  costUsd: number;
  inputTokens?: number;
  outputTokens?: number;
}

export interface LegacyRunStore {
  /** Append one entry; its sequence number is the run's next number. Entries are never changed. */
  appendTranscript(entry: TranscriptAppend): void;
  /** The entries of exactly this run id, in sequence order. */
  readTranscript(runId: string): TranscriptEntry[];
  /** Record one cost event. */
  recordCost(event: CostRecord): void;
  /**
   * Write one turn's cost event and its transcript entry immediately, atomically, in a single
   * transaction. The caller already decided the transcript is visible; the store records both rows
   * together so a turn's cost and its act are never split across a commit boundary.
   */
  recordTurn(cost: CostRecord, entry: TranscriptAppend): void;
  /** The cost events of exactly this run id, in time order. */
  readCostEvents(runId: string): CostEvent[];
  /** Total recorded cost of exactly this run id, in USD. */
  runSpend(runId: string): number;
}

/** JSON-shaped data; adapters must validate finite numbers and reject secrets at runtime. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A root's active execution lease. The epoch fences stale writers, not external providers. */
export type Lease = { rootId: string; epoch: number };
export type ChildStatus = 'completed' | 'stopped' | 'stopped_at_cap';

/** Materialized, non-secret provider configuration; credentials are resolved separately. */
export type ProviderSnapshot = {
  provider: 'openai' | 'anthropic' | 'litellm' | 'mock';
  baseUrl: string;
  model: string;
  maxTokens: number;
  maxTokensField: 'max_tokens' | 'max_completion_tokens';
  temperature: number | null;
  stream: boolean;
  streamUsage: boolean;
  timeoutMs: number;
  extraBody: { [key: string]: Json };
  credentialScope: string;
};

/** Frozen launch inputs, including procedure, dossier, provider and pricing, not live references. */
export type RunSnapshot = {
  version: 1;
  engineRevision: string;
  root: RunConfig;
  children: RunConfig[];
  procedure: ProcedureDefinition;
  dossier: Dossier;
  provider: ProviderSnapshot;
  pricing: { [key: string]: Json };
};

/** Exact machine state, including invisible progress; never reconstruct it from transcripts. */
export type MachineCheckpoint = {
  position: { phaseIndex: number; turnIndex: number; roundIndex: number };
  status: 'running' | 'completed' | 'stopped' | 'stopped_at_cap';
  turnResults: Record<string, Record<string, string>>;
  phaseSummary: Array<{
    phaseId: string;
    status: 'pending' | 'in_progress' | 'completed' | 'skipped';
    turnsCompleted: number;
    turnsTotal: number;
  }>;
  error: string | null;
  turnsTaken: number;
};

export type ActorResult = {
  content: string;
  actType: TranscriptActType;
  isAiGenerated: boolean;
};

/** A dispatched or uncertain call is ambiguous and must never be automatically retried. */
export type ActorState =
  | { state: 'pending' }
  | { state: 'dispatched'; callId: string }
  | { state: 'succeeded'; callId: string; result: ActorResult; costComplete: boolean }
  | { state: 'uncertain'; callId: string; error: string };

export type OpenTurn = {
  ordinal: number;
  phaseId: string;
  turn: Pick<TurnDef, 'actor' | 'act' | 'schema' | 'note' | 'guarantee'>;
  roundIndex: number | null;
  visible: boolean;
  actors: Array<{ actorId: string; progress: ActorState }>;
};

export type ChildTerminal = { status: ChildStatus; sentenza: Sentenza };
export type ChildCheckpoint = {
  version: 1;
  childId: string;
  revision: number;
  machine: MachineCheckpoint;
  openTurn: OpenTurn | null;
  terminal: ChildTerminal | null;
};

export type LoadedRun = {
  snapshot: RunSnapshot;
  children: ChildCheckpoint[];
  recordedSpendUsd: number;
  /** Present only when derived from validated durable refusal evidence. */
  capRefused?: boolean;
};

/** Every child mutation uses the active root lease and an optimistic child revision. */
export type Write = { lease: Lease; childId: string; expectedRevision: number };

/**
 * Proposed strict resume contract, types only. No current adapter or worker implements it, and
 * resume remains disabled. Implementations must validate the active lease and expected revision
 * inside each atomic mutation, reject stale or invalid transitions, and advance the revision.
 * Snapshot creation requires an active lease and atomically creates the snapshot and all initial
 * child checkpoints. Reads must return a consistent view; snapshots and errors contain no secrets.
 *
 * Commit dispatch before invoking a provider. No automatic retry is allowed for dispatched or
 * uncertain calls, including after a crash or an unknown commit outcome: reconcile durable state
 * instead, and fail closed on ambiguity. An epoch fences store writes, not an external request;
 * takeover also requires proof the former owner cannot issue calls. Lease acquisition, owner
 * liveness, budget reservation and transport retry controls are outside this type-only interface.
 *
 * Success atomically persists the matching result, any supplied cost and a transcript entry only
 * when visible. Every success with a complete cost has a cost record, including when the cost is
 * zero. Null means the total is unknown; such a success blocks further calls and resume. Failure
 * records a redacted error, any known lower-bound cost and uncertainty atomically. Cost is
 * estimated, not an invoice.
 * Completed turns and terminal children must not be replayed or published twice.
 */
export interface RunStore {
  createSnapshot(lease: Lease, snapshot: RunSnapshot, initial: ChildCheckpoint[]): void;
  load(rootId: string): LoadedRun | null;
  openTurn(write: Write, machine: MachineCheckpoint, turn: OpenTurn): ChildCheckpoint;
  dispatchActor(write: Write, actorIndex: number, callId: string): ChildCheckpoint;
  actorSucceeded(
    write: Write,
    actorIndex: number,
    callId: string,
    result: ActorResult,
    cost: CostRecord | null,
    costComplete: boolean,
  ): { checkpoint: ChildCheckpoint; transcript: TranscriptEntry | null };
  actorFailed(
    write: Write,
    actorIndex: number,
    callId: string,
    redactedError: string,
    knownCost: CostRecord | null,
  ): ChildCheckpoint;
  checkpointTurn(write: Write, machine: MachineCheckpoint): ChildCheckpoint;
  finishChild(write: Write, machine: MachineCheckpoint, terminal: ChildTerminal): ChildCheckpoint;
  readTranscript(childId: string): TranscriptEntry[];
  readCostEvents(childId: string): CostEvent[];
}
