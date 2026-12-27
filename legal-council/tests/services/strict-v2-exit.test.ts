import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  spawnStrictV2ExitWorker,
  spawnStrictV2HandshakenExitWorker,
  useStrictV2ExitAuthorization,
} from '../../src/services/strict-v2-exit.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const binding = { rootId: 'root', generation: 1 };
let nextRoot = 0;
function freshBinding() {
  return { rootId: `exit-test-${nextRoot++}`, generation: 1 };
}
const workers = new Set<ReturnType<typeof spawnStrictV2ExitWorker>>();
const handshakeWorker = fileURLToPath(new URL('./strict-v2-handshake-worker.ts', import.meta.url));
const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);

function worker(script: string) {
  const child = spawnStrictV2ExitWorker(freshBinding(), process.execPath, ['-e', script], {
    stdio: 'ignore',
  });
  workers.add(child);
  return child;
}

async function waitForFile(path: string): Promise<void> {
  while (!existsSync(path)) await new Promise((resolve) => setTimeout(resolve, 10));
}

afterEach(async () => {
  for (const child of workers) child.stop('SIGKILL');
  await Promise.all([...workers].map((child) => child.exited));
  workers.clear();
});

describe('strict v2 exit authorization', () => {
  it.each(['wrong-binding', 'wrong-pid', 'silent'])(
    'never issues a proof when handshake fails: %s',
    async (mode) => {
      const child = spawnStrictV2HandshakenExitWorker(
        freshBinding(),
        process.execPath,
        [viteNode, handshakeWorker, mode],
        {},
        mode === 'silent' ? 400 : 3000,
      );
      try {
        await expect(child.handshake).rejects.toThrow();
        expect(await child.exited).toBeNull();
      } finally {
        child.stop('SIGKILL');
        await child.exited;
      }
    },
  );

  it('escalates a failed handshake when the child ignores SIGTERM', async () => {
    const script = `
      process.on('SIGTERM', () => {});
      process.on('message', (message) => {
        process.send({ ...message, kind: 'response', pid: process.pid + 1 });
        setInterval(() => {}, 1000);
      });
    `;
    const child = spawnStrictV2HandshakenExitWorker(freshBinding(), process.execPath, [
      '-e',
      script,
    ]);
    try {
      await expect(child.handshake).rejects.toThrow('handshake response rejected');
      expect(
        await Promise.race([
          child.exited,
          new Promise((resolve) => setTimeout(() => resolve('still alive'), 4000)),
        ]),
      ).toBeNull();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  });

  it('terminates a spawned child when a pre-spawn abort rejects the handshake', async () => {
    const controller = new AbortController();
    controller.abort();
    const child = spawnStrictV2HandshakenExitWorker(
      freshBinding(),
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
      { signal: controller.signal },
    );
    try {
      await expect(child.handshake).rejects.toThrow();
      expect(
        await Promise.race([
          child.exited,
          new Promise((resolve) => setTimeout(() => resolve('still alive'), 4000)),
        ]),
      ).toBeNull();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  });

  it.each(['plain', 'handshaken'] as const)(
    'allows forced shutdown of an aborted %s child without authorizing its exit',
    async (kind) => {
      const root = freshBinding();
      const controller = new AbortController();
      const ready = join(mkdtempSync(join(tmpdir(), 'lc-exit-abort-')), 'ready');
      const script = `
        process.on('SIGTERM', () => {});
        process.on('message', (message) => {
          if (message.kind === 'challenge') process.send({ ...message, kind: 'response' });
        });
        require('node:fs').writeFileSync(${JSON.stringify(ready)}, '');
        setInterval(() => {}, 1000);
      `;
      const child =
        kind === 'plain'
          ? spawnStrictV2ExitWorker(root, process.execPath, ['-e', script], {
              signal: controller.signal,
              stdio: 'ignore',
            })
          : spawnStrictV2HandshakenExitWorker(root, process.execPath, ['-e', script], {
              signal: controller.signal,
            });
      try {
        if ('handshake' in child) await child.handshake;
        // Abort only once the child ignores SIGTERM; a slow start would let the abort kill it.
        else await waitForFile(ready);
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(() => spawnStrictV2ExitWorker(root, process.execPath, ['-e', ''])).toThrow(
          'root already supervised',
        );
        expect(child.stop('SIGKILL')).toBe(true);
        expect(await child.exited).toBeNull();
        const next = spawnStrictV2ExitWorker(root, process.execPath, ['-e', '']);
        expect(await next.exited).not.toBeNull();
      } finally {
        child.stop('SIGKILL');
        await child.exited;
        rmSync(dirname(ready), { recursive: true, force: true });
      }
    },
    10000,
  );

  it('does not issue a proof for a handshaken child killed while alive', async () => {
    const script = `
      process.on('message', (message) => {
        process.send({ ...message, kind: 'response' });
        setInterval(() => {}, 1000);
      });
    `;
    const child = spawnStrictV2HandshakenExitWorker(freshBinding(), process.execPath, [
      '-e',
      script,
    ]);
    try {
      await child.handshake;
      expect(child.stop('SIGKILL')).toBe(true);
      expect(await child.exited).toBeNull();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  });

  it.each(['plain', 'handshaken'] as const)(
    'does not authorize a %s child that exits zero after a stop request',
    async (kind) => {
      const script = `
        process.on('SIGTERM', () => process.exit(0));
        const interval = setInterval(() => {}, 1000);
        process.on('message', (message) => {
          if (message.protocol === 'legal-council-strict-v2-stop-1') {
            clearInterval(interval);
            process.disconnect();
            return;
          }
          process.send({ ...message, kind: 'response' });
        });
      `;
      const child = spawnStrictV2HandshakenExitWorker(freshBinding(), process.execPath, [
        '-e',
        script,
      ]);
      try {
        await child.handshake;
        if (kind === 'plain') {
          const plain = worker(`
            process.on('SIGTERM', () => process.exit(0));
            process.stdout.write('ready');
            setInterval(() => {}, 1000);
          `);
          await new Promise((resolve) => setTimeout(resolve, 300));
          expect(plain.stop()).toBe(true);
          expect(await plain.exited).toBeNull();
        } else {
          expect(child.stop()).toBe(true);
          expect(await child.exited).toBeNull();
        }
      } finally {
        child.stop('SIGKILL');
        await child.exited;
      }
    },
  );

  it('queues a graceful stop until delayed startup and handshake complete', async () => {
    const script = `
      const protocol = 'legal-council-strict-v2-startup-1';
      setTimeout(() => {
        process.once('message', () => {
          setTimeout(() => {
            process.once('message', (challenge) => {
              process.send({ ...challenge, kind: 'response' });
              process.once('message', (message) => {
                if (message.protocol !== 'legal-council-strict-v2-stop-1' ||
                    message.kind !== 'stop') process.exit(1);
                setTimeout(() => process.disconnect(), 150);
              });
            });
            process.send({ protocol, kind: 'handshake-ready', pid: process.pid });
          }, 100);
        });
        process.send({ protocol, kind: 'startup-ready', pid: process.pid });
      }, 100);
    `;
    const child = spawnStrictV2HandshakenExitWorker(
      freshBinding(),
      process.execPath,
      ['-e', script],
      {},
      3000,
      { value: 'startup' },
    );
    try {
      expect(child.stop()).toBe(true);
      expect(child.stop()).toBe(true);
      await child.handshake;
      expect(
        await Promise.race([
          child.exited.then(() => 'exited'),
          new Promise((resolve) => setTimeout(() => resolve('draining'), 50)),
        ]),
      ).toBe('draining');
      expect(await child.exited).toBeNull();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  }, 10000);

  it('authorizes an opted-in gated graceful stop only after the exact child exits', async () => {
    const script = `
      const protocol = 'legal-council-strict-v2-startup-1';
      process.once('message', () => {
        process.once('message', (challenge) => {
          process.send({ ...challenge, kind: 'response' });
          process.once('message', (control) => {
            if (control.kind !== 'stop') process.exit(1);
            setTimeout(() => process.disconnect(), 200);
          });
        });
        process.send({ protocol, kind: 'handshake-ready', pid: process.pid });
      });
      process.send({ protocol, kind: 'startup-ready', pid: process.pid });
    `;
    const root = freshBinding();
    const child = spawnStrictV2HandshakenExitWorker(
      root,
      process.execPath,
      ['-e', script],
      {},
      3000,
      {},
      true,
      true,
    );
    try {
      expect(child.stop()).toBe(true);
      const evidence = await child.handshake;
      const expected = {
        ...root,
        workerPid: evidence.pid,
        processIdentity: evidence.processIdentity,
        handshakeNonceId: evidence.handshakeId,
      };
      expect(
        await Promise.race([
          child.exited.then(() => 'exited'),
          new Promise((resolve) => setTimeout(() => resolve('alive'), 50)),
        ]),
      ).toBe('alive');
      const authorization = await child.exited;
      expect(authorization).toEqual(expected);
      expect(await useStrictV2ExitAuthorization(authorization, expected, async () => true)).toBe(
        true,
      );
      expect(await useStrictV2ExitAuthorization(authorization, expected, async () => true)).toBe(
        false,
      );
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  }, 10000);

  it('never authorizes a forced signal after an opted-in graceful stop', async () => {
    const child = spawnStrictV2HandshakenExitWorker(
      freshBinding(),
      process.execPath,
      [
        '-e',
        `process.on('SIGTERM', () => process.exit(0));
        const protocol = 'legal-council-strict-v2-startup-1';
        process.once('message', () => {
          process.send({ protocol, kind: 'handshake-ready', pid: process.pid });
        });
        process.on('message', (message) => {
          if (message.kind === 'challenge') process.send({ ...message, kind: 'response' });
        });
        process.send({ protocol, kind: 'startup-ready', pid: process.pid });
        setInterval(() => {}, 1000);`,
      ],
      {},
      3000,
      {},
      true,
      true,
    );
    try {
      await child.handshake;
      expect(child.stop()).toBe(true);
      expect(child.stop('SIGTERM')).toBe(true);
      expect(await child.exited).toBeNull();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  });

  it.each(['start', 'stop'] as const)(
    'sends a gated %s decision only after the handshake',
    async (expected) => {
      const script = `
        const startupProtocol = 'legal-council-strict-v2-startup-1';
        process.once('message', () => {
          process.once('message', (challenge) => {
            process.send({ ...challenge, kind: 'response' });
            process.once('message', (decision) => {
              if (decision.protocol !== 'legal-council-strict-v2-stop-1' ||
                  decision.kind !== '${expected}') process.exit(1);
              process.disconnect();
            });
          });
          process.send({ protocol: startupProtocol, kind: 'handshake-ready', pid: process.pid });
        });
        process.send({ protocol: startupProtocol, kind: 'startup-ready', pid: process.pid });
      `;
      const child = spawnStrictV2HandshakenExitWorker(
        freshBinding(),
        process.execPath,
        ['-e', script],
        {},
        3000,
        { value: 'startup' },
        true,
      );
      try {
        if (expected === 'stop') expect(child.stop()).toBe(true);
        await child.handshake;
        const authorization = await child.exited;
        if (expected === 'stop') expect(authorization).toBeNull();
        else expect(authorization).toMatchObject({ rootId: expect.any(String) });
      } finally {
        child.stop('SIGKILL');
        await child.exited;
      }
    },
    10000,
  );

  it('retains the child while a graceful stop is ignored', async () => {
    const root = freshBinding();
    const child = spawnStrictV2HandshakenExitWorker(root, process.execPath, [
      '-e',
      `process.on('message', (message) => {
        if (message.kind === 'challenge') process.send({ ...message, kind: 'response' });
      }); setInterval(() => {}, 1000);`,
    ]);
    try {
      await child.handshake;
      expect(child.stop()).toBe(true);
      expect(
        await Promise.race([
          child.exited.then(() => 'exited'),
          new Promise((resolve) => setTimeout(() => resolve('alive'), 150)),
        ]),
      ).toBe('alive');
      expect(() =>
        spawnStrictV2ExitWorker({ ...root, generation: 2 }, process.execPath, ['-e', '']),
      ).toThrow('root already supervised');
      expect(child.stop('SIGKILL')).toBe(true);
      expect(await child.exited).toBeNull();
      const next = spawnStrictV2ExitWorker({ ...root, generation: 2 }, process.execPath, [
        '-e',
        '',
      ]);
      expect(await next.exited).not.toBeNull();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  });

  it('fails closed if handshake fails after a queued stop', async () => {
    const child = spawnStrictV2HandshakenExitWorker(
      freshBinding(),
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      {},
      250,
      { value: 'startup' },
    );
    try {
      expect(child.stop()).toBe(true);
      await expect(child.handshake).rejects.toThrow('startup timed out');
      expect(await child.exited).toBeNull();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  });

  it('does not let callers alter the identity used for handshaken exit proof', async () => {
    const child = spawnStrictV2HandshakenExitWorker(freshBinding(), process.execPath, [
      '-e',
      `process.on('message', (message) => {
        process.send({ ...message, kind: 'response' }, () => setTimeout(() => process.disconnect(), 100));
      });`,
    ]);
    try {
      const handshake = await child.handshake;
      const original = { ...handshake };
      expect(Object.isFrozen(handshake)).toBe(true);
      expect(Reflect.set(handshake, 'rootId', 'other')).toBe(false);
      expect(Reflect.set(handshake, 'handshakeId', '0'.repeat(64))).toBe(false);
      expect(await child.exited).toEqual({
        rootId: original.rootId,
        generation: original.generation,
        workerPid: original.pid,
        processIdentity: original.processIdentity,
        handshakeNonceId: original.handshakeId,
      });
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  });

  it('cannot authorize while the actual spawned child is alive', async () => {
    const child = worker('setInterval(() => {}, 1000)');
    const settle = vi.fn(async () => true);
    await expect(
      useStrictV2ExitAuthorization(child.identity, child.identity, settle),
    ).resolves.toBe(false);
    await expect(
      useStrictV2ExitAuthorization({ ...child.identity }, child.identity, settle),
    ).resolves.toBe(false);
    expect(
      await Promise.race([
        child.exited.then(() => 'exited'),
        new Promise((r) => setTimeout(r, 100)),
      ]),
    ).toBeUndefined();
    expect(settle).not.toHaveBeenCalled();
    expect(child.stop('SIGTERM')).toBe(true);
    expect(await child.exited).toBeNull();
  });

  it('binds a clean observed exit to the exact child and permits one use', async () => {
    const child = worker('process.exit(0)');
    const authorization = await child.exited;
    expect(authorization).toEqual(child.identity);
    expect(child.identity.workerPid).not.toBe(process.pid);
    const settle = vi.fn(async () => true);
    await expect(useStrictV2ExitAuthorization(authorization, child.identity, settle)).resolves.toBe(
      true,
    );
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith(child.identity);
    await expect(useStrictV2ExitAuthorization(authorization, child.identity, settle)).resolves.toBe(
      false,
    );
    await expect(
      useStrictV2ExitAuthorization({ ...authorization }, child.identity, settle),
    ).resolves.toBe(false);
  });

  it.each(['rootId', 'generation', 'workerPid', 'processIdentity'] as const)(
    'rejects a mismatched %s and consumes the proof',
    async (field) => {
      const child = worker('process.exit(0)');
      const authorization = await child.exited;
      const expected = {
        ...child.identity,
        [field]: typeof child.identity[field] === 'number' ? 2 : 'different',
      };
      const settle = vi.fn(async () => true);
      await expect(useStrictV2ExitAuthorization(authorization, expected, settle)).resolves.toBe(
        false,
      );
      await expect(
        useStrictV2ExitAuthorization(authorization, child.identity, settle),
      ).resolves.toBe(false);
      expect(settle).not.toHaveBeenCalled();
    },
  );

  it('does not interchange proofs between different roots of the same generation', async () => {
    const first = worker('process.exit(0)');
    const second = worker('process.exit(0)');
    const [authorization] = await Promise.all([first.exited, second.exited]);
    const settle = vi.fn(async () => true);
    await expect(
      useStrictV2ExitAuthorization(authorization, second.identity, settle),
    ).resolves.toBe(false);
    expect(settle).not.toHaveBeenCalled();
    expect(first.identity.processIdentity).not.toBe(second.identity.processIdentity);
  });

  it('consumes a handshaken exit proof when the nonce does not match', async () => {
    const script = `
      process.on('message', (message) => {
        process.send({ ...message, kind: 'response' }, () => process.disconnect());
      });
    `;
    const childBinding = freshBinding();
    const child = spawnStrictV2HandshakenExitWorker(childBinding, process.execPath, ['-e', script]);
    try {
      const handshake = await child.handshake;
      const authorization = await child.exited;
      const expected = {
        ...childBinding,
        workerPid: handshake.pid,
        processIdentity: handshake.processIdentity,
        handshakeNonceId: handshake.handshakeId,
      };
      const settle = vi.fn(async () => true);
      expect(authorization).toEqual(expected);
      expect(
        await useStrictV2ExitAuthorization(
          authorization,
          { ...expected, handshakeNonceId: 'wrong' },
          settle,
        ),
      ).toBe(false);
      expect(await useStrictV2ExitAuthorization(authorization, expected, settle)).toBe(false);
      expect(settle).not.toHaveBeenCalled();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  });

  it.each(['process.exit(1)', 'process.kill(process.pid, "SIGTERM")'])(
    'does not authorize an abnormal exit: %s',
    async (script) => {
      expect(await worker(script).exited).toBeNull();
    },
  );

  it('does not authorize a spawn failure', async () => {
    const child = spawnStrictV2ExitWorker(freshBinding(), '/nonexistent/strict-v2-worker', [], {
      stdio: 'ignore',
    });
    expect(await child.exited).toBeNull();
  });

  it.each(['false', 'throw'])('retains authorization on settlement %s', async (mode) => {
    const child = worker('process.exit(0)');
    const authorization = await child.exited;
    const settle = vi.fn(async () => {
      if (mode === 'throw') throw new Error('unknown commit');
      return false;
    });
    await expect(useStrictV2ExitAuthorization(authorization, child.identity, settle)).resolves.toBe(
      false,
    );
    await expect(useStrictV2ExitAuthorization(authorization, child.identity, settle)).resolves.toBe(
      false,
    );
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('does not permit concurrent use of one proof', async () => {
    const child = worker('process.exit(0)');
    const authorization = await child.exited;
    let finish!: (value: boolean) => void;
    const settle = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const first = useStrictV2ExitAuthorization(authorization, child.identity, settle);
    await expect(useStrictV2ExitAuthorization(authorization, child.identity, settle)).resolves.toBe(
      false,
    );
    finish(true);
    expect(await first).toBe(true);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it.each(['plain', 'handshaken'] as const)(
    'excludes both supervisor types until the %s child exits',
    async (kind) => {
      const root = freshBinding();
      const script =
        kind === 'plain'
          ? 'setInterval(() => {}, 1000)'
          : `process.on('message', (message) => {
              process.send({ ...message, kind: 'response' });
              setInterval(() => {}, 1000);
            });`;
      const child =
        kind === 'plain'
          ? spawnStrictV2ExitWorker(root, process.execPath, ['-e', script], { stdio: 'ignore' })
          : spawnStrictV2HandshakenExitWorker(root, process.execPath, ['-e', script]);
      try {
        if ('handshake' in child) await child.handshake;
        expect(() => spawnStrictV2ExitWorker(root, process.execPath, ['-e', ''])).toThrow(
          'root already supervised',
        );
        expect(() =>
          spawnStrictV2HandshakenExitWorker({ ...root, generation: 2 }, process.execPath, [
            '-e',
            '',
          ]),
        ).toThrow('root already supervised');
        child.stop('SIGKILL');
        expect(await child.exited).toBeNull();
        const next = spawnStrictV2ExitWorker({ ...root, generation: 2 }, process.execPath, [
          '-e',
          '',
        ]);
        expect(await next.exited).not.toBeNull();
      } finally {
        child.stop('SIGKILL');
        await child.exited;
      }
    },
  );

  it('releases the root claim after a failed spawn or observed failed handshake exit', async () => {
    const failedSpawn = freshBinding();
    const missing = spawnStrictV2ExitWorker(failedSpawn, '/nonexistent/strict-v2-worker', []);
    expect(await missing.exited).toBeNull();
    const retrySpawn = spawnStrictV2ExitWorker(failedSpawn, process.execPath, ['-e', '']);
    expect(await retrySpawn.exited).not.toBeNull();

    const failedHandshake = freshBinding();
    const child = spawnStrictV2HandshakenExitWorker(failedHandshake, process.execPath, [
      viteNode,
      handshakeWorker,
      'wrong-pid',
    ]);
    try {
      await expect(child.handshake).rejects.toThrow();
      expect(await child.exited).toBeNull();
      const retry = spawnStrictV2ExitWorker(failedHandshake, process.execPath, ['-e', '']);
      expect(await retry.exited).not.toBeNull();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  });

  it('allows a subsequent generation while its predecessor proof remains usable', async () => {
    const root = freshBinding();
    const child = spawnStrictV2ExitWorker(root, process.execPath, ['-e', 'process.exit(0)']);
    const authorization = await child.exited;
    const next = spawnStrictV2ExitWorker({ ...root, generation: 2 }, process.execPath, ['-e', '']);
    expect(
      await useStrictV2ExitAuthorization(authorization, child.identity, async () => true),
    ).toBe(true);
    expect(await next.exited).not.toBeNull();
  });

  it('releases the claim when spawn throws synchronously', async () => {
    const root = freshBinding();
    expect(() => spawnStrictV2ExitWorker(root, '\0', [])).toThrow();
    const next = spawnStrictV2ExitWorker(root, process.execPath, ['-e', '']);
    expect(await next.exited).not.toBeNull();
  });

  it('holds the claim after handshake rejection until the child actually exits', async () => {
    const root = freshBinding();
    const child = spawnStrictV2HandshakenExitWorker(root, process.execPath, [
      '-e',
      `process.on('SIGTERM', () => {});
       process.on('message', (message) => {
         process.send({ ...message, kind: 'response', pid: process.pid + 1 });
       });
       setInterval(() => {}, 1000);`,
    ]);
    try {
      await expect(child.handshake).rejects.toThrow();
      expect(() => spawnStrictV2ExitWorker(root, process.execPath, ['-e', ''])).toThrow(
        'root already supervised',
      );
      expect(await child.exited).toBeNull();
      const next = spawnStrictV2ExitWorker({ ...root, generation: 2 }, process.execPath, [
        '-e',
        '',
      ]);
      expect(await next.exited).not.toBeNull();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  });

  it('shares in-flight claims and releases across duplicate module instances', async () => {
    vi.resetModules();
    const first = await import('../../src/services/strict-v2-exit.js');
    vi.resetModules();
    const second = await import('../../src/services/strict-v2-exit.js');
    expect(first.spawnStrictV2ExitWorker).not.toBe(second.spawnStrictV2ExitWorker);
    const root = freshBinding();
    const child = first.spawnStrictV2ExitWorker(root, process.execPath, [
      '-e',
      'setInterval(() => {}, 1000)',
    ]);
    try {
      expect(() =>
        second.spawnStrictV2HandshakenExitWorker({ ...root, generation: 2 }, process.execPath, [
          '-e',
          '',
        ]),
      ).toThrow('root already supervised');
      child.stop('SIGKILL');
      expect(await child.exited).toBeNull();
      const next = second.spawnStrictV2ExitWorker({ ...root, generation: 2 }, process.execPath, [
        '-e',
        '',
      ]);
      expect(() => first.spawnStrictV2ExitWorker(root, process.execPath, ['-e', ''])).toThrow(
        'root already supervised',
      );
      expect(await next.exited).not.toBeNull();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
    }
  });

  it('rejects invalid bindings and shell or detached children', () => {
    expect(() => spawnStrictV2ExitWorker({ rootId: ' root', generation: 1 }, 'x', [])).toThrow();
    expect(() => spawnStrictV2ExitWorker({ rootId: 'root', generation: 0 }, 'x', [])).toThrow();
    expect(() => spawnStrictV2ExitWorker(binding, 'x', [], { detached: true })).toThrow();
    expect(() => spawnStrictV2ExitWorker(binding, 'x', [], { shell: true })).toThrow();
  });
});
