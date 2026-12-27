import { readFileSync, writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import type { prepareStrictV2MockLaunch } from '../../src/services/strict-v2-launch-preparation.js';

const [path, inputPath] = process.argv.slice(2);
if (!path || !inputPath) throw new Error('Expected database and prepared launch paths');

const { superviseStrictV2MockLaunch } = await import('../../dist/services/strict-v2-supervisor.js');
const { LaunchRegistry } = await import('../../dist/services/launch-registry.js');
const prepared = JSON.parse(readFileSync(inputPath, 'utf8')) as ReturnType<
  typeof prepareStrictV2MockLaunch
>;
const db = new Database(path, { fileMustExist: true });
prepareStrictV2Writer(db);
db.function('settlement_barrier', () => {
  writeSync(1, 'settlement-root-written\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  return 0;
});
db.exec(`CREATE TEMP TRIGGER settlement_barrier AFTER UPDATE OF status ON main.runs
  WHEN NEW.id = 'root' AND NEW.status = 'completed'
  BEGIN SELECT settlement_barrier(); END`);

try {
  const worker = superviseStrictV2MockLaunch(new LaunchRegistry(), db, prepared, {
    settleAfterCleanExit: true,
  });
  const startup = await worker.startup;
  writeSync(1, `startup ${JSON.stringify(startup)}\n`);
  const result = await worker.done;
  writeSync(1, `unexpected outcome ${JSON.stringify(result)}\n`);
  process.exitCode = 1;
} finally {
  db.close();
}
