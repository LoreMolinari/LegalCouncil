import { existsSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { setConfigValue } from '../../src/services/settings.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const [path, action, previewToken, ready, start] = process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
prepareStrictV2Writer(db);

try {
  writeFileSync(ready, 'ready');
  const deadline = Date.now() + 15000;
  while (!existsSync(start)) {
    if (Date.now() > deadline) throw new Error('Budget race timed out');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  if (action === 'lower') {
    setConfigValue(db, 'global_budget_usd', '1');
  } else if (action === 'admit') {
    const result = admitExperimentalStrictV2(
      db,
      {
        version: 2,
        rootId: 'root',
        requestId: 'budget-race',
        previewToken,
        approvedCapUsd: 2,
        confirmCost: true,
        acknowledgeUncertainCharges: true,
      },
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
        owner: { processIdentity: 'budget-race-owner', handshakeNonceId: 'budget-race-nonce' },
        operationId: 'budget-race-resume',
      },
      readStrictV2AdmissionBudget,
    );
    process.stdout.write(JSON.stringify(result));
  } else {
    throw new Error('Unknown budget race action');
  }
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  db.close();
}
