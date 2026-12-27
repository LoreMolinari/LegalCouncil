import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { waitStrictV2PrespawnStart } from '../../src/services/strict-v2-prespawn-start.js';

const evidence = {
  rootId: 'root',
  generation: 2,
  pid: 123,
  processIdentity: 'identity',
  handshakeId: 'challenge',
};
const start = { protocol: 'legal-council-strict-v2-prespawn-start-1', kind: 'start', ...evidence };
const stop = { ...start, kind: 'stop' };

describe('pre-spawn start gate', () => {
  it('requires the exact start before allowing execution', async () => {
    const channel = new EventEmitter();
    const gate = waitStrictV2PrespawnStart(evidence, () => {}, 1000, channel);
    try {
      expect(() => gate.assertValid()).toThrow('not received');
      channel.emit('message', start);
      await gate.ready;
      expect(() => gate.assertValid()).not.toThrow();
    } finally {
      gate.close();
    }
  });

  it.each([
    { ...start, rootId: 'other' },
    { ...start, generation: 3 },
    { ...start, pid: 456 },
    { ...start, processIdentity: 'other' },
    { ...start, handshakeId: 'other' },
    { ...start, kind: 'other' },
    { protocol: 'other' },
    null,
  ])('rejects malformed or mismatched control %#', async (message) => {
    const channel = new EventEmitter();
    const gate = waitStrictV2PrespawnStart(evidence, () => {}, 1000, channel);
    try {
      channel.emit('message', message);
      await expect(gate.ready).rejects.toThrow('rejected');
      expect(() => gate.assertValid()).toThrow('rejected');
    } finally {
      gate.close();
    }
  });

  it('invalidates execution after duplicate control or disconnect', async () => {
    const channel = new EventEmitter();
    const gate = waitStrictV2PrespawnStart(evidence, () => {}, 1000, channel);
    try {
      channel.emit('message', start);
      await gate.ready;
      channel.emit('message', start);
      expect(() => gate.assertValid()).toThrow('rejected');
    } finally {
      gate.close();
    }
    const disconnected = waitStrictV2PrespawnStart(evidence, () => {}, 1000, channel);
    try {
      channel.emit('message', start);
      await disconnected.ready;
      channel.emit('disconnect');
      expect(() => disconnected.assertValid()).toThrow('disconnected');
    } finally {
      disconnected.close();
    }
  });

  it('accepts one bound stop after start and rejects duplicates or mismatches', async () => {
    const channel = new EventEmitter();
    const gate = waitStrictV2PrespawnStart(evidence, () => {}, 1000, channel);
    try {
      channel.emit('message', start);
      await gate.ready;
      expect(gate.stopRequested()).toBe(false);
      channel.emit('message', stop);
      expect(gate.stopRequested()).toBe(true);
      expect(() => gate.assertValid()).not.toThrow();
      channel.emit('message', stop);
      expect(() => gate.assertValid()).toThrow('rejected');
    } finally {
      gate.close();
    }
    for (const message of [{ ...stop, pid: 456 }, { ...stop, extra: true }, stop]) {
      const early = waitStrictV2PrespawnStart(evidence, () => {}, 1000, channel);
      channel.emit('message', message);
      await expect(early.ready).rejects.toThrow('rejected');
      early.close();
    }
    for (const message of [
      { ...stop, pid: 456 },
      { ...stop, extra: true },
    ]) {
      const invalid = waitStrictV2PrespawnStart(evidence, () => {}, 1000, channel);
      channel.emit('message', start);
      await invalid.ready;
      channel.emit('message', message);
      expect(invalid.stopRequested()).toBe(false);
      expect(() => invalid.assertValid()).toThrow('rejected');
      invalid.close();
    }
  });

  it('rejects on disconnect, timeout, or lost claim before start', async () => {
    const channel = new EventEmitter();
    const disconnected = waitStrictV2PrespawnStart(evidence, () => {}, 1000, channel);
    channel.emit('disconnect');
    await expect(disconnected.ready).rejects.toThrow('disconnected');
    disconnected.close();

    const timedOut = waitStrictV2PrespawnStart(evidence, () => {}, 1, channel);
    await expect(timedOut.ready).rejects.toThrow('timed out');
    timedOut.close();

    const lost = waitStrictV2PrespawnStart(
      evidence,
      () => {
        throw new Error('claim lost');
      },
      1000,
      channel,
    );
    channel.emit('message', start);
    await expect(lost.ready).rejects.toThrow('rejected');
    lost.close();
  });
});
