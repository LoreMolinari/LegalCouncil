import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { claimStrictV2StartupIntent } from '../../src/db/strict-v2-startup-intent.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const [path, action, previewToken, requestId, ready, start, noncePath] = process.argv.slice(2);
if (!path || !action || !previewToken || !requestId || !ready || !start || !noncePath)
  throw new Error('Invalid startup intent worker arguments');

const db = new Database(path, { fileMustExist: true, timeout: 10000 });
prepareStrictV2Writer(db);
const approval = {
  version: 2 as const,
  rootId: 'root',
  requestId,
  previewToken,
  approvedCapUsd: 2,
  confirmCost: true as const,
  acknowledgeUncertainCharges: true as const,
};

try {
  if (action === 'claim-and-wait') {
    const nonce = claimStrictV2StartupIntent(db, approval);
    writeFileSync(noncePath, nonce);
    writeFileSync(ready, 'claimed');
  } else {
    writeFileSync(ready, 'ready');
  }
  const deadline = Date.now() + 15000;
  while (!existsSync(start)) {
    if (Date.now() > deadline) throw new Error('Startup intent barrier timed out');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  if (action === 'claim') {
    process.stdout.write(JSON.stringify({ nonce: claimStrictV2StartupIntent(db, approval) }));
  } else if (action === 'admit') {
    const result = admitExperimentalStrictV2(
      db,
      approval,
      {
        compatibility: {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope: 'account:1',
        },
        validate: validateStrictV2History,
        generations: {
          replay: replayStrictV2Generations,
          verify: verifyStrictV2GenerationHistory,
        },
        owner: { processIdentity: `worker-${process.pid}`, handshakeNonceId: 'worker-nonce' },
        operationId: `resume-${process.pid}`,
        startupIntentNonce: readFileSync(noncePath, 'utf8'),
      },
      readStrictV2AdmissionBudget,
    );
    process.stdout.write(JSON.stringify(result));
  } else if (action !== 'claim-and-wait') {
    throw new Error('Unknown startup intent worker action');
  }
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  db.close();
}
