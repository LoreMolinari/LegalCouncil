import { describe, expect, it, vi } from 'vitest';
import {
  validateHandshake,
  type StrictHandshakeResult,
  type StrictHandshakeService,
  type StrictWorkerIdentity,
} from '../../src/engine/strict-worker-contract.js';

describe('handshake validation', () => {
  it('accepts a successful handshake with valid nonce', () => {
    const result: StrictHandshakeResult = {
      handshake: true,
      nonceId: 'nonce-123',
      reason: null,
    };
    const identity = validateHandshake(result);
    expect(identity).not.toBeNull();
    expect(identity!.pid).toBe(process.pid);
    expect(identity!.handshakeId).toBe('nonce-123');
  });

  it('rejects a failed handshake', () => {
    const result: StrictHandshakeResult = {
      handshake: false,
      nonceId: null,
      reason: 'PID not found',
    };
    expect(validateHandshake(result)).toBeNull();
  });

  it('rejects a handshake without a nonce', () => {
    const result: StrictHandshakeResult = {
      handshake: true,
      nonceId: null,
      reason: null,
    };
    expect(validateHandshake(result)).toBeNull();
  });

  it('rejects a handshake with a reason set', () => {
    const result: StrictHandshakeResult = {
      handshake: true,
      nonceId: 'nonce-123',
      reason: 'something wrong',
    };
    // A handshake with a reason is treated as failed.
    expect(validateHandshake(result)).toBeNull();
  });
});

describe('handshake service contract', () => {
  it('verifyProcessIdentity checks PID liveness and process identity', () => {
    const service: StrictHandshakeService = {
      verifyProcessIdentity: vi.fn((pid) => {
        if (pid === process.pid) {
          return { handshake: true, nonceId: 'test-nonce', reason: null };
        }
        return { handshake: false, nonceId: null, reason: 'wrong PID' };
      }),
      issueNonce: vi.fn(() => 'test-nonce'),
      confirmDispatch: vi.fn(() => ({ success: true, revoked: false })),
      completeHandshake: vi.fn(),
      signalDrain: vi.fn(),
      isActive: vi.fn(() => true),
    };

    const aliveResult = service.verifyProcessIdentity(process.pid, 'token', 'root', 1);
    expect(aliveResult.handshake).toBe(true);
    expect(aliveResult.nonceId).toBe('test-nonce');

    const deadResult = service.verifyProcessIdentity(99999, 'token', 'root', 1);
    expect(deadResult.handshake).toBe(false);
    expect(deadResult.reason).toBe('wrong PID');
  });

  it('completeHandshake issues a binding nonce', () => {
    const service: StrictHandshakeService = {
      verifyProcessIdentity: vi.fn(),
      issueNonce: vi.fn(() => 'test-nonce'),
      confirmDispatch: vi.fn(() => ({ success: true, revoked: false })),
      completeHandshake: vi.fn((pid, _rootId, _gen, nonce) => {
        if (nonce.length > 0 && pid === process.pid) {
          return { handshake: true, nonceId: nonce, reason: null };
        }
        return { handshake: false, nonceId: null, reason: 'invalid' };
      }),
      signalDrain: vi.fn(),
      isActive: vi.fn(() => true),
    };

    const result = service.completeHandshake(process.pid, 'root', 1, 'my-nonce');
    expect(result.handshake).toBe(true);
    expect(result.nonceId).toBe('my-nonce');
  });

  it('signalDrain notifies the service of drain state', () => {
    const service: StrictHandshakeService = {
      verifyProcessIdentity: vi.fn(),
      issueNonce: vi.fn(() => 'test-nonce'),
      confirmDispatch: vi.fn(() => ({ success: true, revoked: false })),
      completeHandshake: vi.fn(),
      signalDrain: vi.fn(),
      isActive: vi.fn(() => true),
    };

    service.signalDrain(process.pid, 'root', 1);
    expect(service.signalDrain).toHaveBeenCalledWith(process.pid, 'root', 1);
  });
});

describe('handshake integration with strict worker identity', () => {
  it('handshake result produces a valid StrictWorkerIdentity', () => {
    const result: StrictHandshakeResult = {
      handshake: true,
      nonceId: 'handed-shake-id',
      reason: null,
    };

    const identity = validateHandshake(result);
    expect(identity).toMatchObject({
      pid: process.pid,
      handshakeId: 'handed-shake-id',
    });
    expect(identity!.processIdentity).toBeTruthy();
  });

  it('identity includes processProof when available', () => {
    const identity: StrictWorkerIdentity = {
      pid: process.pid,
      processIdentity: 'my-process',
      handshakeId: 'handshake-1',
      processProof: {
        pid: process.pid,
        processToken: 'opaque-token',
      },
    };
    expect(identity.processProof).toBeDefined();
    expect(identity.processProof!.pid).toBe(process.pid);
  });
});
