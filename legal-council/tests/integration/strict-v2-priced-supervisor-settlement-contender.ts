import { existsSync, writeFileSync, writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { bootstrapValidatedStrictV2Launch } from '../../src/services/strict-v2-bootstrap.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const [path, ready, start, barrierMs] = process.argv.slice(2);
if (!path || !ready || !start || !barrierMs) throw new Error('Missing contender arguments');
const fixture = strictV2InitialFixture();
const input = fixture.input;
fixture.db.close();
const root = input.snapshot.run.root;
root.id = 'other';
input.snapshot.run.children[0] = { ...root, id: 'other-1' };
input.checkpoints[0].childId = 'other-1';
const db = new Database(path, { fileMustExist: true, timeout: 10000 });
prepareStrictV2Writer(db);

try {
  writeFileSync(ready, 'ready');
  const deadline = Date.now() + Number(barrierMs);
  while (!existsSync(start)) {
    if (Date.now() > deadline) throw new Error('Launch barrier timed out');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  writeSync(1, 'attempting\n');
  try {
    bootstrapValidatedStrictV2Launch(
      db,
      {
        snapshot: input.snapshot,
        checkpoints: input.checkpoints,
        owner: { pid: process.pid, processIdentity: 'launch-owner', handshakeId: 'launch-nonce' },
      },
      () => 21,
    );
    writeSync(1, 'accepted\n');
  } catch (error) {
    writeSync(2, error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} finally {
  db.close();
}
