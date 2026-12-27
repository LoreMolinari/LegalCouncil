import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { getAppState } from '../../src/db/app-state.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { bootstrapValidatedStrictV2Launch } from '../../src/services/strict-v2-bootstrap.js';
import { admitStrictV2MockPrespawn } from '../../src/services/strict-v2-mock-prespawn-admission.js';

const [path, action, launchPath, approvalPath, locked, release] = process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
prepareStrictV2Writer(db);

function barrier(): void {
  if (locked === '-') return;
  writeFileSync(locked, 'locked');
  const deadline = Date.now() + 15000;
  while (!existsSync(release)) {
    if (Date.now() > deadline) throw new Error('Budget race barrier timed out');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

try {
  const approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
  if (action === 'resume' && locked !== '-') {
    db.function('prespawn_budget_barrier', () => {
      barrier();
      return 0;
    });
    db.exec(`CREATE TEMP TRIGGER prespawn_budget_barrier_trigger BEFORE UPDATE ON main.runs
      WHEN NEW.id = '${approval.rootId.replaceAll("'", "''")}'
      BEGIN SELECT prespawn_budget_barrier(); END`);
  }
  if (action === 'launch') {
    const input = JSON.parse(readFileSync(launchPath, 'utf8'));
    input.owner = {
      pid: process.pid,
      processIdentity: 'budget-launch',
      handshakeId: 'budget-nonce',
    };
    try {
      bootstrapValidatedStrictV2Launch(db, input, () => {
        barrier();
        return Number(getAppState(db, 'config.global_budget_usd'));
      });
      process.stdout.write(JSON.stringify({ action, accepted: true }));
    } catch (error) {
      if (!(error instanceof Error) || !/budget exceeded/i.test(error.message)) throw error;
      process.stdout.write(JSON.stringify({ action, accepted: false }));
    }
  } else if (action === 'resume') {
    const result = admitStrictV2MockPrespawn(db, approval);
    process.stdout.write(
      JSON.stringify({
        action,
        accepted: result.receipt.decision === 'accepted',
        code: result.receipt.code,
        replayed: result.replayed,
        capability: !result.replayed && typeof result.capability === 'string',
      }),
    );
  } else {
    throw new Error('Unknown action');
  }
} catch (error) {
  process.stderr.write(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
} finally {
  db.close();
}
