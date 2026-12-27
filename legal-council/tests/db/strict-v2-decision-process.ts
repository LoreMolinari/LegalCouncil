import { existsSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  findExactStrictV2Decision,
  recordStrictV2Decision,
} from '../../src/db/strict-v2-decisions.js';

// Test-only process: the lock is held until the parent explicitly releases it.
const [path, ready, release, cap, started] = process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
prepareStrictV2Writer(db);
const approval = {
  version: 2 as const,
  rootId: 'root',
  requestId: 'req',
  previewToken: 'token',
  approvedCapUsd: Number(cap),
  confirmCost: true as const,
  acknowledgeUncertainCharges: true as const,
};
try {
  if (started) writeFileSync(started, 'starting');
  const result = strictV2Write(db, () => {
    const prior = findExactStrictV2Decision(db, approval);
    if (prior) return { replayed: true, decision: prior };
    if (ready !== '-') {
      writeFileSync(ready, 'locked');
      const deadline = Date.now() + 8000;
      while (!existsSync(release)) {
        if (Date.now() > deadline) throw new Error('test barrier timed out');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    return {
      replayed: false,
      decision: recordStrictV2Decision(db, {
        approval,
        decision: 'rejected',
        code: 'disabled',
        generation: null,
        decidedAt: 'first',
      }),
    };
  });
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  db.close();
}
