import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';

const [path, boundary] = process.argv.slice(2);
const boundaries = {
  journal: "AFTER INSERT ON main.strict_v2_journal WHEN NEW.operation_id LIKE 'recovery-v2:%'",
  receipt:
    "AFTER INSERT ON main.strict_v2_operation_receipts WHEN NEW.operation_id LIKE 'recovery-v2:%'",
  attempt:
    "AFTER UPDATE ON main.strict_v2_attempts WHEN NEW.root_id = 'root' AND NEW.state = 'orphaned'",
  root: "AFTER UPDATE ON main.strict_v2_roots WHEN NEW.root_id = 'root'",
} as const;
if (!path || !boundary || !(boundary in boundaries)) throw new Error('Invalid worker arguments');

const db = new Database(path, { fileMustExist: true, timeout: 10000 });
prepareStrictV2Writer(db);
const observation = observeStrictV2DeadOwner(db, 'root');
if (!observation) throw new Error('Missing recovery observation');
db.function('recovery_crash_barrier', () => {
  writeSync(1, `at:${boundary}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  return 0;
});
db.exec(`CREATE TEMP TRIGGER recovery_crash_barrier
  ${boundaries[boundary as keyof typeof boundaries]}
  BEGIN SELECT recovery_crash_barrier(); END`);
recoverStrictV2DeadOwner(db, observation);
throw new Error('Recovery unexpectedly passed the crash barrier');
