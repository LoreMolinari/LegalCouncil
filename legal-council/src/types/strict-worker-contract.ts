import type { TranscriptEntry } from './engine.js';
import type { StrictV2DispatchBound } from './strict-v2-dispatch.js';
import type {
  ActorResult,
  ChildCheckpoint,
  ChildTerminal,
  CostRecord,
  Lease,
  MachineCheckpoint,
  OpenTurn,
  Write,
} from './run-store.js';

/**
 * A nonce proven by the caller's process identity during handshake.
 * Must be unique per attempt, non-reusable, and unguessable by other processes.
 */
export type HandshakeNonce = string;

/** Process identity claim; this type does not itself provide OS-backed proof. */
interface StrictProcessProof {
  pid: number;
  /** An OS process creation/start token, to be independently verified. */
  processToken: string;
}

/**
 * Identity learned through the private worker handshake, not a caller-selected PID.
 * The handshakeId is a nonce that proves the caller's process identity was verified
 * against the stored owner in the strict attempts table. A dispatch receipt replay
 * proves persistence only: it is never permission to send a provider request.
 */
export interface StrictWorkerIdentity {
  /** The PID of the process that holds this lease. */
  pid: number;
  /** The process identity learned at handshake time. */
  processIdentity: string;
  /** The handshake nonce ID proving this process passed the initial exchange. */
  handshakeId: HandshakeNonce;
  /** Optional proof for PID reuse detection. */
  processProof?: StrictProcessProof;
}

/**
 * Each write must atomically check the current root/generation, actual calling process identity,
 * handshake nonce, active attempt state and child revision in the same transaction as the mutation.
 * verifyLease is an independent preflight, not a substitute for those checks. A receipt replay
 * proves only that dispatch persisted: it is never permission to send a provider request.
 * No production implementation of this interface is currently registered. Worker-facing
 * mutations must own their outermost durable transaction and reject nesting; a savepoint
 * is not a commit. Return success only after COMMIT has succeeded.
 */
export interface StrictWorkerWrites {
  /**
   * Verify the lease owner matches the caller's identity and epoch.
   * Must check process_identity and handshake_nonce_id against the strict attempts table.
   */
  verifyLease(owner: Readonly<StrictWorkerIdentity>, lease: Readonly<Lease>): void;
  openTurn(
    owner: Readonly<StrictWorkerIdentity>,
    write: Write,
    machine: MachineCheckpoint,
    turn: OpenTurn,
  ): ChildCheckpoint;
  /**
   * Dispatch an actor. The receipt proves persistence only. A 'replayed' result
   * means the dispatch already persisted; the caller must NOT send a second
   * provider request — only observe the outcome via settlement.
   * A 'cap_refused' result never authorizes a provider request. A checkpoint
   * is returned only when the cap refusal itself was durably recorded.
   * A bound records the prepared body identity and conditional maximum cost.
   * Its provenance and provider billing assumptions require independent proof.
   */
  dispatchActor(
    owner: Readonly<StrictWorkerIdentity>,
    write: Write,
    index: number,
    callId: string,
    bound?: Readonly<StrictV2DispatchBound>,
  ):
    | { kind: 'created'; checkpoint: ChildCheckpoint }
    | { kind: 'replayed' }
    | { kind: 'cap_refused'; checkpoint?: ChildCheckpoint };
  actorSucceeded(
    owner: Readonly<StrictWorkerIdentity>,
    write: Write,
    index: number,
    callId: string,
    result: ActorResult,
    cost: CostRecord | null,
    complete: boolean,
  ): { checkpoint: ChildCheckpoint; transcript: TranscriptEntry | null };
  actorFailed(
    owner: Readonly<StrictWorkerIdentity>,
    write: Write,
    index: number,
    callId: string,
    error: string,
    cost: CostRecord | null,
  ): ChildCheckpoint;
  checkpointTurn(
    owner: Readonly<StrictWorkerIdentity>,
    write: Write,
    machine: MachineCheckpoint,
  ): ChildCheckpoint;
  finishChild(
    owner: Readonly<StrictWorkerIdentity>,
    write: Write,
    machine: MachineCheckpoint,
    terminal: ChildTerminal,
  ): ChildCheckpoint;
}
