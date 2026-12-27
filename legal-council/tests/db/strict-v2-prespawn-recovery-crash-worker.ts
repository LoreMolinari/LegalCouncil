import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  recoverExperimentalPricedStrictV2UnboundAdmission,
  recoverStrictV2UnboundAdmission,
} from '../../src/services/strict-v2-prespawn-recovery.js';

const [path, mode, pricing] = process.argv.slice(2);
const points: Record<string, { event: string; table: string; condition: string }> = {
  attempt: {
    event: 'UPDATE',
    table: 'strict_v2_attempts',
    condition: "NEW.generation = 2 AND NEW.state = 'abandoned'",
  },
  revision: {
    event: 'UPDATE',
    table: 'strict_v2_roots',
    condition: 'NEW.active_generation = 2 AND NEW.root_revision = OLD.root_revision + 1',
  },
  journal: {
    event: 'INSERT',
    table: 'strict_v2_journal',
    condition: "NEW.operation_type = 'resume_abandoned'",
  },
  receipt: {
    event: 'INSERT',
    table: 'strict_v2_operation_receipts',
    condition: "NEW.kind = 'resume_abandoned'",
  },
};
if (!path || (!points[mode] && mode !== 'committed')) throw new Error('Invalid crash point');
const db = new Database(path, { fileMustExist: true, timeout: 10000 });
prepareStrictV2Writer(db);
function block(): void {
  writeSync(1, `${mode}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
if (mode !== 'committed') {
  const point = points[mode];
  db.function('recovery_crash_point', () => {
    block();
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER recovery_crash AFTER ${point.event} ON main.${point.table}
    WHEN ${point.condition} BEGIN SELECT recovery_crash_point(); END`);
}
if (pricing === 'priced') recoverExperimentalPricedStrictV2UnboundAdmission(db, 'root');
else recoverStrictV2UnboundAdmission(db, 'root');
if (mode !== 'committed') throw new Error('Crash point not reached');
block();
