import Database from 'better-sqlite3';
import { acquireStrictV2OwnedHandoff } from '../../src/services/strict-v2-owned-handoff.js';

async function main(): Promise<void> {
  const db = new Database(process.argv[2], { fileMustExist: true });
  if (process.argv[3] === 'no-ipc') {
    try {
      await acquireStrictV2OwnedHandoff(db, { rootId: 'root', generation: 1 });
      process.exitCode = 2;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'Strict v2 handshake unavailable')
        process.exitCode = 3;
    } finally {
      db.close();
    }
    return;
  }
  const handoff = await acquireStrictV2OwnedHandoff(db, { rootId: 'root', generation: 1 });
  process.send!({ kind: 'acquired', evidence: handoff.evidence });
  process.on('disconnect', () => {
    try {
      handoff.assertHeld();
      process.exitCode = 2;
    } catch {
      process.exitCode = 0;
    }
  });
  process.on('message', (message: unknown) => {
    if (message === 'check') {
      try {
        handoff.assertHeld();
        process.send!({ kind: 'held' });
      } catch {
        process.send!({ kind: 'lost' });
      }
    }
    if (message === 'release') {
      handoff.releaseAfterDrain();
      try {
        handoff.assertHeld();
        process.send!({ kind: 'unexpected' });
      } catch {
        process.send!({ kind: 'released' });
      }
    }
    if (message === 'exit') {
      db.close();
      process.exit(0);
    }
  });
}

void main().catch(() => {
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
