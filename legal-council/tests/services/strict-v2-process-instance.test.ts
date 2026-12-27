import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const worker = fileURLToPath(new URL('./strict-v2-process-instance-worker.mjs', import.meta.url));

async function run(mode: string): Promise<Record<string, unknown>> {
  const child = spawn(process.execPath, [worker, mode], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  let errors = '';
  child.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr!.on('data', (chunk: Buffer) => (errors += chunk.toString()));
  const [code] = await once(child, 'exit');
  expect(code, errors).toBe(0);
  return JSON.parse(output) as Record<string, unknown>;
}

describe('strict v2 process-local claims across module instances', () => {
  it('excludes overlapping supervisors and reuses the claim after a clean exit', async () => {
    expect(await run('supervisors')).toEqual({
      during: true,
      after: true,
      authorized: true,
      nextAuthorized: true,
    });
  });

  it.each(['child-claim', 'parent-claim'])(
    'does not reuse a handshake claim across imports after a timeout: %s',
    async (mode) => {
      expect(await run(mode)).toEqual({
        duplicate: 'Strict v2 handshake unavailable',
        timeout: 'Strict v2 handshake timed out',
        after: 'Strict v2 handshake unavailable',
      });
    },
  );
});
