import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startStrictV2Child } from '../../src/services/strict-v2-startup-protocol.js';

const children = new Set<ChildProcess>();
const binding = { rootId: 'root', generation: 2 };
const source = `
  const protocol = 'legal-council-strict-v2-startup-1';
  process.once('message', () => {
    process.once('message', (challenge) => {
      process.send({ ...challenge, kind: 'response' });
    });
    process.send({ protocol, kind: 'handshake-ready', pid: process.pid });
  });
  // Stay alive after answering: an early exit would settle the startup before the callback.
  setInterval(() => {}, 1000);
  process.send({ protocol, kind: 'startup-ready', pid: process.pid });
`;

function worker(): ChildProcess {
  const child = spawn(process.execPath, ['-e', source], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  children.add(child);
  return child;
}

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }
  children.clear();
});

describe('strict v2 startup send ordering', () => {
  it.each(['success', 'failure'])(
    'waits for the startup send callback after handshake: %s',
    async (outcome) => {
      const child = worker();
      const original = child.send.bind(child);
      let callback!: (error: Error | null) => void;
      vi.spyOn(child, 'send').mockImplementation((message, done) => {
        const sendDone = done as unknown as (error: Error | null) => void;
        return original(message, (error) => {
          if (error || (message && typeof message === 'object' && 'kind' in message))
            sendDone(error);
          else callback = sendDone;
        });
      });
      let settled = false;
      const result = startStrictV2Child(
        child,
        { failed: false, exited: false, stopRequested: false },
        { startup: true },
        binding,
        5000,
      );
      void result.then(
        () => (settled = true),
        () => (settled = true),
      );
      await new Promise<void>((resolve) => {
        child.on('message', (message: unknown) => {
          if (
            message &&
            typeof message === 'object' &&
            'kind' in message &&
            message.kind === 'response'
          )
            resolve();
        });
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      callback(outcome === 'failure' ? new Error('send failed') : null);
      if (outcome === 'failure') await expect(result).rejects.toThrow('startup send failed');
      else await expect(result).resolves.toMatchObject(binding);
    },
  );
});
