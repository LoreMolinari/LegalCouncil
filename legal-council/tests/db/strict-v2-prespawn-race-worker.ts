import { existsSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { abandonStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-abandon.js';
import { admitStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { bindStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-binding.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { recoverStrictV2UnboundAdmission } from '../../src/services/strict-v2-prespawn-recovery.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const [path, start, ready, mode, requestId, previewToken] = process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
prepareStrictV2Writer(db);

function execute(capability?: string): unknown {
  if (mode === 'admit')
    return admitStrictV2Prespawn(
      db,
      {
        version: 2,
        rootId: 'root',
        requestId,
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
        validateGenerations: validateStrictV2GenerationPolicy,
      },
      readStrictV2AdmissionBudget,
    );
  if (mode === 'abandon') {
    abandonStrictV2Prespawn(db, 'root', 2);
    return { outcome: 'abandoned' };
  }
  if (mode === 'recover') {
    recoverStrictV2UnboundAdmission(db, 'root');
    return { outcome: 'abandoned' };
  }
  const claim = claimStrictV2Execution(db, 'root');
  try {
    bindStrictV2Prespawn(
      db,
      { rootId: 'root', generation: 2, capability: capability ?? '', processIdentity: 'child' },
      claim,
    );
    return { outcome: 'bound' };
  } finally {
    claim.release();
  }
}

function run(capability?: string): void {
  try {
    writeFileSync(ready, 'ready');
    const deadline = Date.now() + 8000;
    while (!existsSync(start)) {
      if (Date.now() > deadline) throw new Error('test barrier timed out');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    process.send?.({ result: execute(capability) });
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    db.close();
    process.disconnect?.();
  }
}

if (mode === 'bind') {
  process.once('message', (message: { capability: string }) => run(message.capability));
} else {
  run();
}
