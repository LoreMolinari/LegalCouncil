import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { admitStrictV2MockPrespawn } from '../../src/services/strict-v2-mock-prespawn-admission.js';
import { superviseStrictV2PrespawnOfflineMock } from '../../src/services/strict-v2-prespawn-supervisor.js';
import { prepareStrictV2MockResumePreview } from '../../src/services/strict-v2-resume-preview.js';

const [path, point] = process.argv.slice(2);
if (!path || !point) throw new Error('Missing settlement crash arguments');
const db = new Database(path, { fileMustExist: true });
prepareStrictV2Writer(db);
const approval = {
  version: 2 as const,
  rootId: 'root',
  requestId: 'settlement-crash',
  previewToken: prepareStrictV2MockResumePreview(db, 'root').previewToken,
  approvedCapUsd: 2,
  confirmCost: true as const,
  acknowledgeUncertainCharges: true as const,
};
const admission = admitStrictV2MockPrespawn(db, approval);
if (admission.replayed || !admission.capability) throw new Error('Admission failed');

function block(): void {
  writeSync(1, `${point}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

if (point !== 'committed') {
  const trigger = {
    receipt: "AFTER INSERT ON main.strict_v2_final_settlements WHEN NEW.root_id = 'root'",
    child: "AFTER UPDATE OF status ON main.runs WHEN NEW.id = 'child'",
    root: "AFTER UPDATE OF status ON main.runs WHEN NEW.id = 'root'",
  }[point];
  if (!trigger) throw new Error('Unknown crash point');
  db.function('settlement_crash_point', () => {
    block();
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER settlement_crash_point ${trigger}
    BEGIN SELECT settlement_crash_point(); END`);
}
const control = superviseStrictV2PrespawnOfflineMock(
  db,
  { rootId: 'root', generation: 2 },
  admission.capability,
  10000,
);
await control.ready;
const result = await control.done;
if (result.status !== 'settled' || result.workerStatus !== 'completed')
  throw new Error(`Settlement failed: ${JSON.stringify(result)}`);
if (point === 'committed') block();
throw new Error(`Crash point not reached: ${point}`);
