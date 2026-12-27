import { isMainThread } from 'node:worker_threads';
import type { TranscriptEntry } from '../types/engine.js';
import type {
  ChildCheckpoint,
  ChildStatus,
  CostRecord,
  Lease,
  LoadedRun,
  RunSnapshot,
  RunStore,
} from '../types/run-store.js';
import type {
  HandshakeNonce,
  StrictWorkerIdentity,
  StrictWorkerWrites,
} from '../types/strict-worker-contract.js';
import type { AgentCallParams, AgentCallResult } from './providers/types.js';

export type {
  HandshakeNonce,
  StrictWorkerIdentity,
  StrictWorkerWrites,
} from '../types/strict-worker-contract.js';

/**
 * The result of a handshake exchange. If handshake is true, the nonce is
 * accepted and the caller may proceed to bind transport. If false, the
 * caller must not attempt any further operations on this lease.
 */
export interface StrictHandshakeResult {
  handshake: boolean;
  /** Nonce to use for subsequent dispatch and mutation calls. */
  nonceId: HandshakeNonce | null;
  /** Error explaining rejection, when handshake is false. */
  reason: string | null;
}

/**
 * Contract for a process identity and drain handshake. No production implementation
 * is wired; accepting a caller-supplied token or PID alone does not prove identity.
 */
export interface StrictHandshakeService {
  /**
   * Verify the caller's process identity. Returns success only if:
   * - The PID is alive (process.kill(pid, 0) succeeds)
   * - The process identity matches the stored attempt
   * - The epoch is current (no takeover has occurred)
   * - No other attempt is currently active for this root
   *
   * The handshakeId in the result must be used with every subsequent dispatch.
   */
  verifyProcessIdentity(
    pid: number,
    processToken: string,
    rootId: string,
    expectedGeneration: number,
  ): StrictHandshakeResult;

  /**
   * Issue a fresh nonce for a pending dispatch. The caller must have
   * completed verifyProcessIdentity before calling this. Returns null
   * if the handshake has been revoked between verification and dispatch.
   */
  issueNonce(rootId: string, generation: number): HandshakeNonce | null;

  /**
   * Confirm a dispatch with the issued nonce. The server records the
   * nonce against the attempt so it cannot be replayed for a different call.
   * Returns success only if the nonce matches and the attempt is still active.
   */
  confirmDispatch(
    rootId: string,
    generation: number,
    nonceId: HandshakeNonce,
    callId: string,
  ): { success: boolean; revoked: boolean };

  /**
   * Complete the handshake by exchanging the nonce. The server issues a
   * handshake_id that binds all subsequent operations to this process.
   */
  completeHandshake(
    pid: number,
    rootId: string,
    generation: number,
    nonce: HandshakeNonce,
  ): StrictHandshakeResult;

  /**
   * Signal that the process is draining and no new work will be dispatched.
   * The attempt state moves to 'draining' → 'drained' → 'orphaned'.
   */
  signalDrain(pid: number, rootId: string, generation: number): void;

  /**
   * Check if the handshake is still active for a given root.
   * Returns null if the handshake was revoked or the attempt is orphaned.
   */
  isActive(rootId: string, generation: number): boolean | null;
}

/** Completeness means validated usage was priced, not that provider invoices are reconciled. */
export type StrictTransportResult = AgentCallResult & { costComplete: boolean };
/**
 * callOnce performs exactly one local fetch without redirects or implicit retries.
 * singleAttempt: true enforces redirect: 'error' and exactly-zero retries at the
 * transport layer — an errored request may have reached the provider, and the
 * transport must not independently retry. The transport layer must not buffer or
 * deduplicate calls; each invocation is a fresh wire operation.
 *
 * drain resolves only after the request and all local cleanup have ended, on
 * success and failure alike. A failed call may include a cost lower bound, not
 * proof of its complete cost. Neither this seam nor the local lease can fence or
 * guarantee exactly-once execution at a remote provider or proxy.
 */
export interface StrictBoundTransport {
  /** Exactly one fetch, no redirects, no implicit retries. */
  callOnce(params: AgentCallParams): Promise<StrictTransportResult>;
  /**
   * Wait for the request to fully complete and release all local resources.
   * Must resolve on success AND failure. Blocking the worker until this
   * resolves is essential: the reservation must not be released while
   * the provider may still bill for an in-flight request.
   */
  drain(): Promise<void>;
}
interface StrictPreparedRequestBase {
  readonly body: string;
  readonly bodySha256: string;
  readonly requestBytes: number;
  readonly date?: string;
}
export type StrictPreparedRequest = StrictPreparedRequestBase &
  (
    | { readonly costUpperBoundUsd: number; readonly proxyCostEstimateUsd?: never }
    | { readonly costUpperBoundUsd: null; readonly proxyCostEstimateUsd: number }
  );
export interface StrictPreparedTransport {
  prepare(
    params: Readonly<AgentCallParams>,
    inputBound: Readonly<{ tokensPerByte: number; framingTokens: number }>,
  ): Readonly<StrictPreparedRequest>;
  callPrepared(request: Readonly<StrictPreparedRequest>): Promise<StrictTransportResult>;
  drain(): Promise<void>;
}
export interface StrictTrustedService {
  /** Must replay the full raw history and publications; a callback returning true is not proof. */
  validate(view: Readonly<LoadedRun>, lease: Readonly<Lease>): true;
  /** Bind frozen settings and independently verify the resolved credential scope. */
  bind(snapshot: Readonly<RunSnapshot>): StrictBoundTransport | StrictPreparedTransport;
  /** The handshake service for process identity verification. */
  handshake?: StrictHandshakeService;
}
export interface StrictWorkerOptions {
  store: RunStore;
  writes: StrictWorkerWrites;
  owner: StrictWorkerIdentity;
  lease: Lease;
  trusted: StrictTrustedService;
  executionScope?: string;
  /** Conditional assumptions require independent proof; this option is not production authority. */
  boundedDispatch?: Readonly<{ tokensPerByte: number; framingTokens: number }>;
  /** Stops after active calls drain, terminalizing each unfinished child without new dispatches. */
  signal?: AbortSignal;
  stopRequested?: () => boolean;
  /** Experimental fault injection, evaluated only after a durable completed turn. */
  interruptAfterCheckpoint?: (checkpoint: Readonly<ChildCheckpoint>) => boolean;
  /** Observational only; exceptions cannot undo the committed result. */
  onActorCommitted?: (event: {
    childId: string;
    cost: CostRecord | null;
    transcript: TranscriptEntry | null;
  }) => void;
}
export class UndrainedTransport extends Error {}
/**
 * Thrown by a transport's prepare when a request cannot be priced in the run's frozen policy: its
 * input exceeds the policy limit or the pricing window has ended. Nothing was sent, so the worker
 * stops cleanly; any other preparation failure is an error.
 */
export class StrictRequestUnpriced extends Error {}

export function validWorkerContext(options: StrictWorkerOptions): boolean {
  const rootId = options.lease?.rootId;
  return (
    isMainThread &&
    typeof rootId === 'string' &&
    !!rootId &&
    rootId.trim() === rootId &&
    Number.isSafeInteger(options.lease.epoch) &&
    options.lease.epoch >= 1 &&
    options.owner?.pid === process.pid &&
    typeof options.owner.processIdentity === 'string' &&
    !!options.owner.processIdentity.trim() &&
    typeof options.owner.handshakeId === 'string' &&
    !!options.owner.handshakeId.trim() &&
    (options.executionScope === undefined ||
      (typeof options.executionScope === 'string' && !!options.executionScope.trim())) &&
    !!options.writes &&
    typeof options.writes.verifyLease === 'function'
  );
}

/**
 * Validate the handshake result from StrictHandshakeService.
 * Returns a StrictWorkerIdentity only when the handshake is fully verified.
 * This must happen before any provider binding or dispatch.
 */
export function validateHandshake(result: StrictHandshakeResult): StrictWorkerIdentity | null {
  if (!result.handshake || !result.nonceId || result.reason) return null;
  return {
    pid: process.pid,
    processIdentity: process.pid.toString(),
    handshakeId: result.nonceId,
  };
}

/** An undrained result must retain the attempt and reservation until verified process death. */
export type StrictWorkerResult =
  /** `reason` is set when the run stopped because a request could not be priced. */
  | { status: ChildStatus; children: ChildCheckpoint[]; reason?: string }
  | { status: 'interrupted'; reason: string }
  | { status: 'error'; reason: string }
  | { status: 'uncertain' | 'undrained'; reason: string };
