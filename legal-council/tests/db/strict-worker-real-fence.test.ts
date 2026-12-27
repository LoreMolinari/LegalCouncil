import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createStrictActors } from '../../src/db/strict-actors.js';
import { actorWrite, seedActorDatabase } from '../integration/strict-crash-fixture.js';

// Exercises the SQLite actor fence only. The injected validator is deliberately not a semantic proof.
describe('strict actor real PID and epoch fence', () => {
  it('rejects a live different process, then rejects a stale epoch on its own process', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-pid-fence-'));
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    try {
      await once(child, 'spawn');
      if (!child.pid) throw new Error('Missing spawned PID');
      const otherDb = seedActorDatabase(join(dir, 'other.sqlite'), child.pid);
      const ownDb = seedActorDatabase(join(dir, 'own.sqlite'), process.pid);
      try {
        const other = createStrictActors(otherDb, { validate: () => true });
        expect(() => other.dispatchActor(actorWrite(1), 0, 'call')).toThrow(
          'Invalid or stale strict lease',
        );
        expect(otherDb.prepare('SELECT count(*) FROM strict_calls').pluck().get()).toBe(0);
        const own = createStrictActors(ownDb, { validate: () => true });
        expect(() => own.dispatchActor(actorWrite(1, 2), 0, 'call')).toThrow(
          'Invalid or stale strict lease',
        );
        expect(ownDb.prepare('SELECT count(*) FROM strict_calls').pluck().get()).toBe(0);
        expect(own.dispatchActor(actorWrite(1), 0, 'call').revision).toBe(2);
        expect(ownDb.prepare('SELECT generation, state FROM strict_calls').get()).toEqual({
          generation: 1,
          state: 'dispatched',
        });
      } finally {
        ownDb.close();
        otherDb.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
