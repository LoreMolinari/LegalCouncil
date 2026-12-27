import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendStrictV2PrespawnCapability } from '../../src/services/strict-v2-prespawn-ipc.js';

const workerPath = fileURLToPath(new URL('./strict-v2-prespawn-ipc-worker.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const binding = { rootId: 'root', generation: 2 };
const capability = 'ab'.repeat(32);
const children = new Set<ChildProcess>();

function worker(mode: string): ChildProcess {
  const child = spawn(process.execPath, [viteNodePath, workerPath, mode], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child);
  return child;
}

afterEach(async () => {
  await Promise.all(
    [...children].map(async (child) => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }),
  );
  children.clear();
});

describe('private strict v2 pre-spawn capability transfer', () => {
  it.each(['success', 'failure'])(
    'waits for both send callbacks after acknowledgement and handles %s',
    async (outcome) => {
      const child = worker('receive-callbacks');
      const original = child.send.bind(child);
      const callbacks: Array<(error: Error | null) => void> = [];
      vi.spyOn(child, 'send').mockImplementation((message, callback) => {
        if (typeof callback !== 'function') throw new Error('Expected send callback');
        const done: (error: Error | null) => void = callback;
        return original(message, (error) => {
          if (error) done(error);
          else callbacks.push(done);
        });
      });
      let settled = false;
      const transfer = sendStrictV2PrespawnCapability(child, binding, capability, 5000);
      void transfer.then(
        () => (settled = true),
        () => (settled = true),
      );
      await new Promise<void>((resolve) => {
        child.on('message', (message: unknown) => {
          if (
            message &&
            typeof message === 'object' &&
            'kind' in message &&
            message.kind === 'after-ack'
          )
            resolve();
        });
      });
      expect(settled).toBe(false);
      expect(callbacks).toHaveLength(2);
      callbacks[0](null);
      expect(settled).toBe(false);
      callbacks[1](outcome === 'failure' ? new Error('send failed') : null);
      if (outcome === 'failure') await expect(transfer).rejects.toThrow('capability send failed');
      else await expect(transfer).resolves.toBeUndefined();
    },
  );

  it('transfers exactly once to the intended child without argv, env or output leakage', async () => {
    const child = worker('receive');
    let output = '';
    child.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr!.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const result = new Promise<Record<string, unknown>>((resolve) => {
      child.on('message', (message: unknown) => {
        if (
          message &&
          typeof message === 'object' &&
          'kind' in message &&
          message.kind === 'result'
        )
          resolve(message as Record<string, unknown>);
      });
    });
    await sendStrictV2PrespawnCapability(child, binding, capability, 5000);
    const received = await result;
    expect(received.hash).toBe(createHash('sha256').update(capability).digest('hex'));
    expect(received.duplicate).toBe(true);
    expect(JSON.stringify(received.argv)).not.toContain(capability);
    expect(JSON.stringify(received.env)).not.toContain(capability);
    expect(output).not.toContain(capability);
    await expect(sendStrictV2PrespawnCapability(child, binding, capability)).rejects.toThrow(
      'unavailable',
    );
  });

  it.each(['wrong-root', 'wrong-generation', 'wrong-pid', 'duplicate-ready', 'wrong-ack'])(
    'rejects %s traffic',
    async (mode) => {
      const child = worker(mode);
      await expect(
        sendStrictV2PrespawnCapability(child, binding, capability, 5000),
      ).rejects.toThrow(/rejected|disconnected|exited/);
      expect(child.connected).toBe(false);
    },
  );

  it.each(['disconnect', 'exit', 'disconnect-after-capability'])(
    'fails closed on %s',
    async (mode) => {
      const child = worker(mode);
      await expect(
        sendStrictV2PrespawnCapability(child, binding, capability, 5000),
      ).rejects.toThrow(/disconnected|exited|send failed/);
    },
  );

  it.each(['wrong-root', 'wrong-generation', 'bad-token', 'duplicate'])(
    'child rejects %s capability messages',
    async (mode) => {
      const child = worker(mode === 'duplicate' ? 'receive-duplicate' : 'receive-adversarial');
      let successful = false;
      const exited = once(child, 'exit');
      child.send({
        protocol: 'legal-council-strict-v2-prespawn-capability-1',
        kind: 'begin',
        ...binding,
        pid: child.pid,
      });
      child.on('message', (message: unknown) => {
        if (!message || typeof message !== 'object' || !('kind' in message)) return;
        if (message.kind === 'unexpected-success') successful = true;
        if (message.kind !== 'offer') return;
        const transfer = {
          protocol: 'legal-council-strict-v2-prespawn-capability-1',
          kind: 'capability',
          rootId: mode === 'wrong-root' ? 'other' : binding.rootId,
          generation: mode === 'wrong-generation' ? 3 : binding.generation,
          pid: child.pid,
          nonce: 'cd'.repeat(32),
          capability: mode === 'bad-token' ? 'invalid' : capability,
        };
        child.send(transfer);
        if (mode === 'duplicate') child.send(transfer);
      });
      const [code] = await exited;
      expect(code).toBe(1);
      expect(successful).toBe(false);
    },
  );

  it('times out and refuses reuse even after failure', async () => {
    const child = worker('silent');
    await expect(sendStrictV2PrespawnCapability(child, binding, capability, 500)).rejects.toThrow(
      /timed out/,
    );
    expect(child.connected).toBe(false);
    await expect(sendStrictV2PrespawnCapability(child, binding, capability)).rejects.toThrow(
      /unavailable/,
    );
  });

  it('rejects concurrent use and invalid inputs without exposing the capability', async () => {
    const child = worker('silent');
    const pending = sendStrictV2PrespawnCapability(child, binding, capability, 500);
    await expect(sendStrictV2PrespawnCapability(child, binding, capability)).rejects.toThrow(
      /unavailable/,
    );
    await expect(pending).rejects.toThrow(/timed out/);
    await expect(
      sendStrictV2PrespawnCapability(worker('silent'), { ...binding, generation: 1 }, capability),
    ).rejects.toThrow(/unavailable/);
    await expect(
      sendStrictV2PrespawnCapability(worker('silent'), binding, 'bad-secret'),
    ).rejects.toThrow(/unavailable/);
  });
});
