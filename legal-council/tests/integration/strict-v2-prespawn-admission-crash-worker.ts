import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../dist/db/strict-v2-connection.js';
import { LaunchRegistry } from '../../dist/services/launch-registry.js';
import { bridgeStrictV2MockPrespawn } from '../../dist/services/strict-v2-prespawn-bridge.js';

const [path, mode, previewToken] = process.argv.slice(2);
const barriers: Record<string, { table: string; event: string; condition: string }> = {
  reservation: {
    table: 'runs',
    event: 'UPDATE',
    condition: "NEW.id = 'root' AND NEW.status = 'running'",
  },
  attempt: {
    table: 'strict_v2_attempts',
    event: 'INSERT',
    condition: "NEW.root_id = 'root' AND NEW.generation = 2",
  },
  root: {
    table: 'strict_v2_roots',
    event: 'UPDATE',
    condition: "NEW.root_id = 'root' AND NEW.active_generation = 2",
  },
  capability: {
    table: 'strict_v2_spawn_capabilities',
    event: 'INSERT',
    condition: "NEW.root_id = 'root' AND NEW.generation = 2",
  },
  parent: {
    table: 'strict_v2_parent_provenance',
    event: 'INSERT',
    condition: "NEW.root_id = 'root' AND NEW.generation = 2",
  },
  journal: {
    table: 'strict_v2_journal',
    event: 'INSERT',
    condition: "NEW.root_id = 'root' AND NEW.generation = 2",
  },
  decision: {
    table: 'strict_v2_resume_decisions',
    event: 'INSERT',
    condition: "NEW.root_id = 'root' AND NEW.request_id = 'request'",
  },
  provenance: {
    table: 'strict_v2_accepted_provenance',
    event: 'INSERT',
    condition: "NEW.root_id = 'root' AND NEW.request_id = 'request'",
  },
};
if (!path || !previewToken || (!barriers[mode] && mode !== 'committed'))
  throw new Error('Invalid admission crash arguments');
const db = new Database(path, { fileMustExist: true, timeout: 10000 });
prepareStrictV2Writer(db);
function block(): void {
  writeSync(1, `${mode}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
if (mode !== 'committed') {
  const barrier = barriers[mode];
  db.function('admission_crash_barrier', () => {
    block();
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER admission_crash_barrier AFTER ${barrier.event}
    ON main.${barrier.table} WHEN ${barrier.condition}
    BEGIN SELECT admission_crash_barrier(); END`);
}
const result = bridgeStrictV2MockPrespawn(db, new LaunchRegistry(), {
  version: 2,
  rootId: 'root',
  requestId: 'request',
  previewToken,
  approvedCapUsd: 2,
  confirmCost: true,
  acknowledgeUncertainCharges: true,
});
if (mode !== 'committed' || result.replayed || result.receipt.decision !== 'accepted')
  throw new Error('Admission did not reach the requested boundary');
block();
