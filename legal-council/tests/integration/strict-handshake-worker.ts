/**
 * Multiprocess worker fixture for strict handshake and dispatch fencing tests.
 * Spawned via vite-node with: node vite-node.mjs strict-handshake-worker.ts <db-path> <mode>
 *
 * Modes:
 * - 'dispatch': opens a turn and dispatches an actor, then exits
 * - 'drain-block': dispatches then blocks on drain until 'release-drain' is received on stdin
 * - 'success': dispatches and commits a successful actor
 */
import Database from 'better-sqlite3';
import { createStrictActors } from '../../src/db/strict-actors.js';
import { applyStrictSchemaV1 } from '../../src/db/strict-schema.js';

const args = process.argv.slice(2);
if (args.length < 2) {
  console.error('Usage: strict-handshake-worker.ts <db-path> <mode>');
  process.exit(1);
}

const dbPath = args[0];
const mode = args[1];
const db = new Database(dbPath);
db.pragma('foreign_keys = ON');
db.pragma('synchronous = FULL');

let resolved = false;
function report(message: string): void {
  if (!resolved) {
    resolved = true;
    console.log(message);
  }
}

process.on('uncaughtException', (err) => {
  if (!resolved) {
    resolved = true;
    console.error(`error: ${err.message}`);
  }
  process.exit(1);
});

async function runDispatch(): Promise<void> {
  const store = createStrictActors(db, { validate: () => true });

  const write = {
    lease: { rootId: 'root', epoch: 1 },
    childId: 'child',
    expectedRevision: 1,
  };

  // Verify owner PID matches.
  const ownerPid = db.prepare('SELECT owner_pid FROM runs WHERE id = ?').get('root') as {
    owner_pid: number | null;
  };
  if (ownerPid?.owner_pid !== process.pid) {
    report(`error: lease mismatch: expected ${process.pid}, got ${ownerPid?.owner_pid}`);
    return;
  }

  store.dispatchActor(write, 0, 'handshake-call');
  report('dispatched');

  if (mode === 'drain-block') {
    // Block until release-drain is received.
    const release = new Promise<void>((resolve) => {
      process.stdin.once('data', (chunk) => {
        if (chunk.toString().includes('release-drain')) {
          resolve();
        }
      });
    });
    await release;
  }
}

async function runDrainBlock(): Promise<void> {
  await runDispatch();
}

async function runSuccess(): Promise<void> {
  const store = createStrictActors(db, { validate: () => true });

  const write = {
    lease: { rootId: 'root', epoch: 1 },
    childId: 'child',
    expectedRevision: 1,
  };

  store.dispatchActor(write, 0, 'success-call');
  report('dispatched');

  // Complete the success.
  store.actorSucceeded(
    write,
    0,
    'success-call',
    { content: 'answer', actType: 'oral', isAiGenerated: true },
    { id: 'success-call', runId: 'child', provider: 'openai', model: 'model', costUsd: 0.5 },
    true,
  );
  report('committed');
}

db.transaction(() => applyStrictSchemaV1(db))();

if (mode === 'dispatch') {
  runDispatch().catch(() => process.exit(1));
} else if (mode === 'drain-block') {
  runDrainBlock().catch(() => process.exit(1));
} else if (mode === 'success') {
  runSuccess().catch(() => process.exit(1));
} else {
  console.error(`Unknown mode: ${mode}`);
  process.exit(1);
}
