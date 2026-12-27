import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { bootstrapValidatedStrictV2Launch } from '../../src/services/strict-v2-bootstrap.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const [path, action, inputPath, token, budget, ready, locked, release] = process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
prepareStrictV2Writer(db);

function readBudget(): number {
  if (!db.inTransaction) throw new Error('Budget read outside transaction');
  if (locked !== '-') {
    writeFileSync(locked, 'locked');
    const deadline = Date.now() + 15000;
    while (!existsSync(release)) {
      if (Date.now() > deadline) throw new Error('Lock barrier timed out');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  return Number(budget);
}

try {
  if (action === 'resume' && locked !== '-') {
    db.function('resume_barrier', () => {
      writeFileSync(locked, 'locked');
      const deadline = Date.now() + 15000;
      while (!existsSync(release)) {
        if (Date.now() > deadline) throw new Error('Lock barrier timed out');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      return 0;
    });
    db.exec(`CREATE TEMP TRIGGER resume_barrier_trigger BEFORE UPDATE ON main.runs
      WHEN NEW.id = 'root' BEGIN SELECT resume_barrier(); END`);
  }
  writeFileSync(ready, 'ready');
  if (action === 'launch') {
    const input = JSON.parse(readFileSync(inputPath, 'utf8'));
    input.owner.pid = process.pid;
    bootstrapValidatedStrictV2Launch(db, input, readBudget);
    process.stdout.write(JSON.stringify({ action }));
  } else if (action === 'resume') {
    const result = admitExperimentalStrictV2(
      db,
      {
        version: 2,
        rootId: 'root',
        requestId: 'mixed-request',
        previewToken: token,
        approvedCapUsd: 2,
        confirmCost: true,
        acknowledgeUncertainCharges: true,
      },
      {
        compatibility: {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope: '',
        },
        validate: validateStrictV2History,
        generations: {
          replay: replayStrictV2Generations,
          verify: verifyStrictV2GenerationHistory,
        },
        owner: { processIdentity: 'mixed-owner', handshakeNonceId: 'mixed-nonce' },
        operationId: 'mixed-resume',
      },
      readStrictV2AdmissionBudget,
    );
    process.stdout.write(JSON.stringify(result));
  } else {
    throw new Error('Unknown action');
  }
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  db.close();
}
