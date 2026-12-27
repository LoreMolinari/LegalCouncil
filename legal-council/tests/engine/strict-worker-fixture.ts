import type { RunStore } from '../../src/types/run-store.js';
import type {
  StrictWorkerIdentity,
  StrictWorkerWrites,
  StrictHandshakeService,
  StrictHandshakeResult,
  HandshakeNonce,
} from '../../src/engine/strict-worker-contract.js';

// Unit double only: this does not implement a transactional or process identity fence.
export const workerIdentity: StrictWorkerIdentity = {
  pid: process.pid,
  processIdentity: 'test-process',
  handshakeId: 'test-handshake',
};
export function workerWrites(store: RunStore): StrictWorkerWrites {
  return {
    verifyLease() {},
    openTurn: (_owner, ...args) => store.openTurn(...args),
    dispatchActor: (_owner, write, index, callId) => ({
      kind: 'created',
      checkpoint: store.dispatchActor(write, index, callId),
    }),
    actorSucceeded: (_owner, ...args) => store.actorSucceeded(...args),
    actorFailed: (_owner, ...args) => store.actorFailed(...args),
    checkpointTurn: (_owner, ...args) => store.checkpointTurn(...args),
    finishChild: (_owner, ...args) => store.finishChild(...args),
  };
}

/**
 * A no-op handshake service for tests that do not need process identity verification.
 * Always returns success, so the worker proceeds to bind transport.
 * isActive tracks handshake state per rootId: a verified handshake remains active
 * until signalDrain is called or the handshake is explicitly revoked.
 */
export function mockHandshake(): StrictHandshakeService {
  let active = true;
  const nonces = new Map<string, HandshakeNonce>();
  const verified = new Map<string, boolean>();

  return {
    verifyProcessIdentity(
      _pid: number,
      _token: string,
      rootId: string,
      _gen: number,
    ): StrictHandshakeResult {
      if (!active) return { handshake: false, nonceId: null, reason: 'handshake revoked' };
      verified.set(rootId, true);
      nonces.set(rootId, 'mock-nonce');
      return { handshake: true, nonceId: 'mock-nonce', reason: null };
    },
    issueNonce(rootId: string, _gen: number): HandshakeNonce | null {
      if (!active) return null;
      verified.set(rootId, true);
      const nonce = `nonce-${rootId}-${Math.random().toString(36).slice(2)}`;
      nonces.set(rootId, nonce);
      return nonce;
    },
    confirmDispatch(
      rootId: string,
      _gen: number,
      nonceId: string,
      _callId: string,
    ): { success: boolean; revoked: boolean } {
      const stored = nonces.get(rootId);
      if (!stored) return { success: false, revoked: !active };
      const match = stored === nonceId;
      if (!match) {
        nonces.delete(rootId);
        verified.delete(rootId);
      }
      return { success: match, revoked: false };
    },
    completeHandshake(
      _pid: number,
      rootId: string,
      _gen: number,
      _nonce: string,
    ): StrictHandshakeResult {
      verified.set(rootId, true);
      nonces.set(rootId, 'mock-nonce');
      return { handshake: true, nonceId: 'mock-nonce', reason: null };
    },
    signalDrain(): void {
      active = false;
    },
    isActive(rootId: string, _gen: number): boolean | null {
      if (!active) return null;
      // A handshake is active if it was verified (even without explicit nonce flow)
      // or if a nonce was issued for this root.
      return verified.get(rootId) ?? nonces.has(rootId);
    },
  };
}

/**
 * A revoked handshake service for tests that need to verify revocation behavior.
 */
export function revokedHandshake(): StrictHandshakeService {
  return {
    verifyProcessIdentity(
      _pid: number,
      _token: string,
      _rootId: string,
      _gen: number,
    ): StrictHandshakeResult {
      return { handshake: false, nonceId: null, reason: 'revoked before verify' };
    },
    issueNonce(): null {
      return null;
    },
    confirmDispatch(): { success: boolean; revoked: boolean } {
      return { success: false, revoked: true };
    },
    completeHandshake(): StrictHandshakeResult {
      return { handshake: false, nonceId: null, reason: 'revoked before complete' };
    },
    signalDrain(): void {},
    isActive(): null {
      return null;
    },
  };
}
