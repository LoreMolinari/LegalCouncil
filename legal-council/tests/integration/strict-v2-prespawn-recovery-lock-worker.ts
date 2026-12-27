import { existsSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../dist/db/strict-v2-connection.js';
import { recoverStrictV2UnboundAdmission } from '../../dist/services/strict-v2-prespawn-recovery.js';

const [path, readyPath, proceedPath] = process.argv.slice(2);
const db = new Database(path, { fileMustExist: true, timeout: 10000 });
prepareStrictV2Writer(db);
try {
  db.function('recovery_lock_barrier', () => {
    writeFileSync(readyPath, 'ready');
    const deadline = Date.now() + 15000;
    while (!existsSync(proceedPath)) {
      if (Date.now() > deadline) throw new Error('Recovery barrier timed out');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER recovery_lock_barrier BEFORE UPDATE ON main.strict_v2_attempts
    WHEN NEW.root_id = 'root' AND NEW.generation = 2 AND NEW.state = 'abandoned'
    BEGIN SELECT recovery_lock_barrier(); END`);
  process.stdout.write(`${recoverStrictV2UnboundAdmission(db, 'root')}\n`);
} finally {
  db.close();
}
