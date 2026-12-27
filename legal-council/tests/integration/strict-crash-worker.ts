import Database from 'better-sqlite3';
import { writeSync } from 'node:fs';
import { createStrictActors } from '../../src/db/strict-actors.js';
import { actorCost, actorResult, actorWrite } from './strict-crash-fixture.js';

// Blocks the process at a known synchronous point until the parent sends SIGKILL.
function signalAndWait(message: string): never {
  writeSync(1, `${message}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  throw new Error('Unexpected wakeup');
}

const [path, mode] = process.argv.slice(2);
process.stdin.once('data', () => {
  try {
    const db = new Database(path);
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    // This stub permits the isolated actor API to run; it does not validate semantic history.
    const store = createStrictActors(db, {
      validate: ({ stage, transition }) => {
        if (
          (mode === 'inside-success' || mode === 'inside-dispatch') &&
          stage === 'after' &&
          typeof transition === 'object' &&
          transition !== null &&
          'action' in transition &&
          typeof transition.action === 'object' &&
          transition.action !== null &&
          'kind' in transition.action &&
          ((mode === 'inside-success' && transition.action.kind === 'success') ||
            (mode === 'inside-dispatch' && transition.action.kind === 'dispatch'))
        ) {
          signalAndWait(mode);
        }
        return true;
      },
    });
    store.dispatchActor(actorWrite(1), 0, 'call');
    if (mode === 'dispatch') signalAndWait('dispatched');
    if (mode === 'failure') {
      store.actorFailed(actorWrite(2), 0, 'call', 'provider failed', actorCost);
      signalAndWait('failed');
    }
    store.actorSucceeded(actorWrite(2), 0, 'call', actorResult, actorCost, true);
    signalAndWait('committed');
  } catch (error) {
    writeSync(1, `error:${error instanceof Error ? error.message : String(error)}\n`);
    process.stdin.destroy();
    process.exitCode = 1;
  }
});
