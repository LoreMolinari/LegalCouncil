import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  answerStrictV2Parent,
  challengeStrictV2Child,
} from '../../src/services/strict-v2-handshake.js';

const workerPath = fileURLToPath(new URL('./strict-v2-handshake-worker.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const binding = { rootId: 'root', generation: 1 };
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

describe('experimental strict v2 parent-child handshake', () => {
  it.each(['success', 'failure'])(
    'waits for the challenge send callback after the response: %s',
    async (outcome) => {
      const child = worker('answer-wait');
      const original = child.send.bind(child);
      let callback!: (error: Error | null) => void;
      vi.spyOn(child, 'send').mockImplementation((message, done) => {
        const sendDone = done as unknown as (error: Error | null) => void;
        return original(message, (error) => {
          if (error) sendDone(error);
          else callback = sendDone;
        });
      });
      let settled = false;
      const result = challengeStrictV2Child(child, binding);
      void result.then(
        () => (settled = true),
        () => (settled = true),
      );
      await once(child, 'message');
      expect(settled).toBe(false);
      callback(outcome === 'failure' ? new Error('send failed') : null);
      if (outcome === 'failure') await expect(result).rejects.toThrow('handshake send failed');
      else await expect(result).resolves.toMatchObject(binding);
    },
  );

  it('rejects a duplicate response while the send callback is pending', async () => {
    const child = worker('answer-wait');
    const original = child.send.bind(child);
    vi.spyOn(child, 'send').mockImplementation((message, done) => {
      const sendDone = done as unknown as (error: Error | null) => void;
      return original(message, (error) => {
        if (error) sendDone(error);
      });
    });
    const result = challengeStrictV2Child(child, binding);
    const [response] = await once(child, 'message');
    child.emit('message', response);
    await expect(result).rejects.toThrow('handshake response rejected');
  });

  it('exchanges matching evidence with a distinct child over IPC', async () => {
    const child = worker('answer');
    let output = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    const exited = once(child, 'exit');
    const evidence = await challengeStrictV2Child(child, binding);
    await exited;
    expect(child.pid).not.toBe(process.pid);
    expect(evidence).toMatchObject({ ...binding, pid: child.pid });
    expect(evidence.processIdentity).toMatch(/^[a-f0-9]{64}$/);
    expect(evidence.handshakeId).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(evidence)).toBe(true);
    expect(evidence.handshakeId).not.toBe(evidence.processIdentity);
    expect(JSON.parse(output)).toEqual(evidence);
  });

  it('issues distinct evidence for separate children of the same generation', async () => {
    const first = worker('answer');
    const second = worker('answer');
    const [firstEvidence, secondEvidence] = await Promise.all([
      challengeStrictV2Child(first, binding),
      challengeStrictV2Child(second, binding),
    ]);
    expect(firstEvidence.pid).not.toBe(secondEvidence.pid);
    expect(firstEvidence.processIdentity).not.toBe(secondEvidence.processIdentity);
    expect(firstEvidence.handshakeId).not.toBe(secondEvidence.handshakeId);
  });

  it.each(['wrong-pid', 'wrong-nonce', 'wrong-root', 'replay'])(
    'rejects a %s response',
    async (mode) => {
      await expect(challengeStrictV2Child(worker(mode), binding)).rejects.toThrow(
        'handshake response rejected',
      );
    },
  );

  it('rejects a challenge whose generation differs from the child expectation', async () => {
    await expect(challengeStrictV2Child(worker('wrong-binding'), binding)).rejects.toThrow(
      /disconnected|exited/,
    );
  });

  it.each(['disconnect', 'exit'])('fails when the child %ss mid-handshake', async (mode) => {
    await expect(challengeStrictV2Child(worker(mode), binding)).rejects.toThrow(
      /disconnected|exited/,
    );
  });

  it('times out rather than accepting a silent process', async () => {
    await expect(challengeStrictV2Child(worker('silent'), binding, 1000)).rejects.toThrow(
      'handshake timed out',
    );
  });

  it('rejects invalid bindings and unavailable IPC', async () => {
    const child = worker('silent');
    await expect(challengeStrictV2Child(child, { rootId: ' root', generation: 1 })).rejects.toThrow(
      'handshake unavailable',
    );
    await expect(challengeStrictV2Child(child, { rootId: 'root', generation: 0 })).rejects.toThrow(
      'handshake unavailable',
    );
    await expect(challengeStrictV2Child(child, binding, 0)).rejects.toThrow(
      'handshake unavailable',
    );
    await expect(answerStrictV2Parent({ rootId: '', generation: 1 })).rejects.toThrow(
      'handshake unavailable',
    );
  });

  it('refuses to reuse a child channel even after a failed challenge', async () => {
    const child = worker('wrong-pid');
    await expect(challengeStrictV2Child(child, binding)).rejects.toThrow(
      'handshake response rejected',
    );
    await expect(challengeStrictV2Child(child, binding)).rejects.toThrow('handshake unavailable');
  });

  it('refuses concurrent challenges on the same child channel', async () => {
    const child = worker('silent');
    const pending = challengeStrictV2Child(child, binding, 300);
    await expect(challengeStrictV2Child(child, binding)).rejects.toThrow('handshake unavailable');
    await expect(pending).rejects.toThrow('handshake timed out');
  });
});
