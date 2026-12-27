import { existsSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.ts';
import { reserveStrictV2ResumeCap } from '../../src/db/strict-v2-reservation.ts';

const [path, rootId, ready, start] = process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
prepareStrictV2Writer(db);
try {
  writeFileSync(ready, 'ready');
  const deadline = Date.now() + 10000;
  while (!existsSync(start)) {
    if (Date.now() > deadline) throw new Error('barrier timed out');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  const reservation = strictV2Write(db, () => reserveStrictV2ResumeCap(db, rootId, 2, 3));
  process.stdout.write(JSON.stringify(reservation));
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  db.close();
}
